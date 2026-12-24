import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from 'playwright'
import { Sarvam } from '../packages/sarvam'
import { tools, parseCall } from '../packages/policy'

// Only invoked by test:live. Use an isolated test credential. No live desktop content,
// microphone input or execution of returned proposals is used in these provider checks.
const key = process.env.SARVAM_API_KEY
const live = { timeout: 60_000, skip: !key && 'SARVAM_API_KEY is not configured' }

test('Sarvam 105B returns a registered function call', live, async () => {
  const reply = await new Sarvam(key!).chat({
    messages: [{ role: 'user', content: 'Use open_app to open Paint now.' }],
    tools, signal: AbortSignal.timeout(40_000),
  })
  assert.ok(reply.call)
  assert.deepEqual(parseCall(reply.call.name, reply.call.arguments), { name: 'open_app', args: { app: 'paint' } })
})

test('Gemma 4 reads a synthetic application window', live, async () => {
  const browser = await chromium.launch({ channel: 'msedge', chromiumSandbox: true })
  try {
    const page = await browser.newPage({ viewport: { width: 700, height: 400 } })
    await page.setContent('<h1>Test application</h1><button style="font-size:30px">Export report</button>')
    const result = await new Sarvam(key!).perceive({
      jpeg: await page.screenshot({ type: 'jpeg' }), question: 'Identify the visible button.',
      signal: AbortSignal.timeout(40_000),
    })
    assert.ok(result.controls.some(item => /export report/i.test(item.name)))
  } finally { await browser.close() }
})

test('Bulbul V4 Flash audio yields real Saaras V4 partial and final events', live, async () => {
  const provider = new Sarvam(key!)
  const data: Buffer[] = []
  const signal = AbortSignal.timeout(50_000)
  await provider.speak({
    text: 'Please open a new document in Notepad and leave the window open.',
    language: 'en-IN', speaker: 'shubh_enhi_ads', pace: 1, signal,
    onAudio: chunk => data.push(chunk),
  })
  const audio = Buffer.concat(data)
  assert.ok(audio.length >= 48_000)
  // Resample the known 24 kHz mono output to the 16 kHz input for this loopback test.
  const pcm = Buffer.alloc(Math.floor(audio.length / 6) * 4 + 64_000)
  for (let i = 0; i < pcm.length - 64_000; i += 2)
    pcm.writeInt16LE(audio.readInt16LE(Math.floor(i * 0.75) * 2), i)
  let partial = false
  let final = ''
  let failed = false
  const listener = await provider.listen({
    signal, language: 'en-IN', codemix: false,
    onEvent: event => {
      if (event.type === 'partial' && event.text) partial = true
      if (event.type === 'final') final += event.text
    },
    onError: () => { failed = true },
  })
  try {
    for (let offset = 0; offset < pcm.length && !failed; offset += 1280) {
      listener.write(pcm.subarray(offset, offset + 1280))
      await delay(40, undefined, { signal })
    }
    const deadline = Date.now() + 8000
    while (!failed && !final && Date.now() < deadline) await delay(80, undefined, { signal })
    assert.equal(failed, false)
    assert.ok(partial)
    assert.match(final, /notepad|note pad/i)
  } finally { listener.close() }
})
