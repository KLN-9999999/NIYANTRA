import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Sarvam, SpeechEvent } from '../packages/sarvam'
import { preferences } from '../packages/contracts'
import { VoiceSession } from '../packages/voice'

const prefs = preferences.parse({ cloud: true, microphone: true, speak: true, inspect: true })

async function setup() {
  const commands: string[] = []
  let receive!: (event: SpeechEvent) => void
  let synthesis!: Parameters<Sarvam['speak']>[0]
  const voice = new VoiceSession({
    async micStart() { commands.push('start') }, async micStop() { commands.push('end') },
    async play() { commands.push('audio') }, async silence() { commands.push('silence') },
  }, async () => ({
    async listen(request) {
      receive = request.onEvent
      return { write() { commands.push('chunk') }, close() { commands.push('closed') } }
    },
    async speak(request) {
      synthesis = request
      request.onAudio(Buffer.alloc(200))
      await new Promise<void>(resolve => request.signal.addEventListener('abort', () => resolve(), { once: true }))
    },
  }), {
    changed() {}, stop() { commands.push('stop') }, pause() { commands.push('pause') },
    speechStart() { commands.push('hold') }, instruction(text) { commands.push(text) },
  })
  await voice.listen(prefs)
  return { voice, commands, receive, synthesis: () => synthesis }
}

test('transcription replaces partials, commits final once and discards audio after mute', async () => {
  const { voice, commands, receive } = await setup()
  voice.pcm('AAAA')
  receive({ type: 'start' })
  receive({ type: 'partial', text: 'Open', index: 0 })
  receive({ type: 'partial', text: 'Open Notepad', index: 0 })
  assert.equal(voice.state.partial, 'Open Notepad')
  assert.deepEqual(commands, ['start', 'chunk', 'hold'])
  receive({ type: 'final', text: 'Open Paint', index: 0 })
  receive({ type: 'final', text: 'Open Paint', index: 0 })
  voice.stop()
  voice.pcm('AAAA')
  receive({ type: 'final', text: 'Late task', index: 1 })
  assert.deepEqual(commands, ['start', 'chunk', 'hold', 'Open Paint', 'closed', 'end'])
})

test('speech onset aborts synthesis and late output is dropped', async () => {
  const { voice, commands, receive, synthesis } = await setup()
  const speaking = voice.speak('Review the task', prefs)
  await Promise.resolve()
  assert.equal(voice.state.speaking, true)
  receive({ type: 'start' })
  assert.ok(synthesis().signal.aborted)
  synthesis().onAudio(Buffer.alloc(400))
  await speaking
  assert.deepEqual(commands, ['start', 'audio', 'silence', 'hold'])
  voice.stop()
})

test('a provisional stop is allowed but other provisional actions are not', async () => {
  const { voice, commands, receive } = await setup()
  receive({ type: 'partial', text: 'stop', index: 0 })
  assert.deepEqual(commands, ['start', 'stop'])
  voice.stop()
})
