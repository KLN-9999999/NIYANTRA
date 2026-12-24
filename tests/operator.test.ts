import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { Operator } from '../packages/agent'
import type { DesktopPort } from '../packages/automation/native'
import { preferences, type Observation, type Phase } from '../packages/contracts'
import type { Approval } from '../packages/policy'
import type { Sarvam } from '../packages/sarvam'
import { Journal } from '../packages/storage'

const prefs = preferences.parse({ inspect: true, control: true })
const cloud = { ...prefs, cloud: true }
const note: Observation = {
  app: 'notepad', target: '10-20', display: null, bounds: { x: 0, y: 0, width: 600, height: 500 },
  controls: [{ id: 'editor', name: 'Editor', role: 'document', enabled: true, bounds: { x: 0, y: 25, width: 600, height: 475 } }],
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(r => { resolve = r })
  return { promise, resolve }
}

function fixture(t: TestContext, options: {
  approve?: (value: Approval) => Promise<boolean>
  chat?: Sarvam['chat']
  verify?: boolean
} = {}) {
  const journal = new Journal(':memory:')
  const actions: string[] = []
  const reviews: Approval[] = []
  let lease = ''
  let current: Observation | null = null
  let content = ''
  const port: DesktopPort = {
    async arm(id) { lease = id },
    async stop() { lease = '' },
    async pause() { lease = '' },
    async check(id) { assert.ok(lease && lease === id) },
    async observe() { return current },
    async launch(id, app) {
      assert.equal(id, lease)
      actions.push(app)
      current = { ...note, app }
    },
    async newNote() { actions.push('new'); current = note; return current },
    async writeNote(id, target, text) {
      assert.equal(lease, id)
      assert.equal(target, current?.target)
      actions.push('write')
      content = text
    },
    async verifyNote(_id, _target, text) { return options.verify ?? (text === content) },
    async press() { assert.fail('unexpected press') },
    async focus() { assert.fail('unexpected focus') },
    async frame() { assert.fail('unexpected capture') },
    async endFrames() {},
  }
  const agent = new Operator({
    port, journal, changed() {}, announce() {},
    async provider() {
      return {
        chat: options.chat ?? (async () => { throw new Error('unexpected reasoning request') }),
        async perceive() { throw new Error('unexpected image request') },
      }
    },
    browser: { async search() { throw new Error('unexpected web search') } },
    async approve(review) {
      reviews.push(review)
      assert.equal(lease, '', 'input disarmed while awaiting approval')
      return options.approve ? options.approve(review) : true
    },
  })
  t.after(() => { agent.cancel(); journal.close() })
  async function wait(phase: Phase, status?: string) {
    const until = Date.now() + 5000
    while (agent.state.phase !== phase || (status && agent.state.status !== status)) {
      if (Date.now() > until) assert.fail(`Expected ${phase}, observed ${agent.state.phase}: ${agent.state.reply}`)
      await delay(10)
    }
  }
  return {
    agent, journal, actions, wait, reviews,
    lease: () => lease, content: () => content,
    moveTarget() { current = { ...note, target: '11-21' } },
  }
}

test('offline Notepad task is approved once, verified independently and disarmed', async t => {
  const f = fixture(t)
  f.agent.submit('Write "Niyantra ready" in Notepad', prefs)
  await f.wait('COMPLETED')
  assert.deepEqual(f.actions, ['new', 'write'])
  assert.equal(f.content(), 'Niyantra ready')
  assert.equal(f.reviews.length, 1)
  assert.equal(f.lease(), '')
  assert.doesNotMatch(JSON.stringify(f.journal.export()), /Niyantra ready/)
})

test('rejecting a proposed change has no effect and closes the session', async t => {
  const f = fixture(t, { approve: async () => false })
  f.agent.submit('Notepad: should not be written', prefs)
  await f.wait('CANCELLED')
  assert.deepEqual(f.actions, [])
  assert.equal(f.journal.list()[0].activities.at(-1)?.level, 'approval')
})

test('E20: successful injection with mismatched readback never succeeds or repeats', async t => {
  const f = fixture(t, { verify: false })
  f.agent.submit('Notepad: wrong text', prefs)
  await f.wait('FAILED')
  assert.deepEqual(f.actions, ['new', 'write'])
  assert.match(f.agent.state.reply, /exact text/)
})

test('a changed target between annotation and write prevents stale input', async t => {
  const f = fixture(t)
  f.agent.submit('Notepad: sample', prefs)
  await f.wait('EXECUTING', 'Entering the approved text')
  f.moveTarget()
  await f.wait('FAILED')
  assert.deepEqual(f.actions, ['new'])
})

test('E16/E17 logic: physical takeover revokes the lease; emergency stop also works when paused', async t => {
  const f = fixture(t)
  f.agent.submit('Notepad: sample', prefs)
  await f.wait('EXECUTING', 'Entering the approved text')
  const lease = f.lease()
  f.agent.nativeEvent('takeover', lease)
  await f.wait('PAUSED')
  assert.equal(f.lease(), '')
  f.agent.nativeEvent('emergency', lease)
  await f.wait('CANCELLED')
  assert.deepEqual(f.actions, ['new'])
})

test('E14/E15 logic: resume creates a fresh lease and obtains a new approval', async t => {
  const first = deferred<boolean>()
  let count = 0
  const f = fixture(t, { approve: () => ++count === 1 ? first.promise : Promise.resolve(true) })
  f.agent.submit('Notepad: sample', prefs)
  await f.wait('WAITING_FOR_APPROVAL')
  f.agent.pause()
  first.resolve(true)
  await delay(15)
  assert.deepEqual(f.actions, [])
  f.agent.resume(prefs)
  await f.wait('COMPLETED')
  assert.equal(count, 2)
  assert.deepEqual(f.actions, ['new', 'write'])
})

test('E12: a stale provider response after redirection cannot dispatch an old action', async t => {
  const pending = deferred<Awaited<ReturnType<Sarvam['chat']>>>()
  const f = fixture(t, { chat: () => pending.promise })
  f.agent.submit('open Notepad', cloud)
  await f.wait('PLANNING')
  f.agent.submit('Open Paint', prefs)
  pending.resolve({ text: '', call: { id: 'old', name: 'open_app', arguments: { app: 'notepad' } } })
  await f.wait('COMPLETED')
  assert.deepEqual(f.actions, ['paint'])
})

test('tool results include verified evidence and a matching call ID on the next provider turn', async t => {
  let step = 0
  const f = fixture(t, {
    chat: async request => {
      if (!step++) return { text: '', call: { id: 'a', name: 'open_app', arguments: { app: 'notepad' } } }
      const result = request.messages.find(message => message.role === 'tool')
      assert.equal(result?.tool_call_id, 'a')
      assert.match(String(result?.content), /foreground/)
      return { text: 'Done.' }
    },
  })
  f.agent.submit('Please open Notepad.', cloud)
  await f.wait('COMPLETED')
  assert.equal(step, 2)
  assert.deepEqual(f.actions, ['notepad'])
})

test('unregistered tools, free-text success claims and repeated calls cannot produce success', async t => {
  for (const proposal of [
    { text: '', call: { id: 'x', name: 'send_email', arguments: {} } },
    { text: 'All done!' },
    { text: '', call: { id: 'x', name: 'open_app', arguments: { app: 'paint' } } },
  ]) {
    const f = fixture(t, { chat: async () => proposal })
    f.agent.submit('Complete this task', cloud)
    await f.wait('FAILED')
    assert.equal(f.actions.length, proposal.call?.name === 'open_app' ? 1 : 0)
  }
})
