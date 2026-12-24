import { test } from 'node:test'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Operator } from '../packages/agent'
import { WindowsHost } from '../packages/automation/native'
import { preferences, running } from '../packages/contracts'
import { Journal } from '../packages/storage'

// This test leaves a real, unsaved Notepad document open. It is not part of unattended CI.
const isolated = process.env.NIYANTRA_ISOLATED_TEST_PC === '1'
test('Real Notepad: create a blank document and verify an exact Unicode draft', {
  skip: !isolated && 'Use a dedicated unlocked Windows test account with Notepad closed.',
  timeout: 45_000,
}, async t => {
  const port = new WindowsHost(resolve('artifacts/native/Niyantra.Windows.exe'))
  const journal = new Journal(':memory:')
  const expected = 'Niyantra ready · नमस्ते'
  const agent = new Operator({
    port, journal, changed() {}, announce() {},
    async provider() { throw new Error('No cloud access in this test.') },
    browser: { async search() { throw new Error('No browser access in this test.') } },
    async approve(review) {
      return review.allow === 'Create note' && review.detail.endsWith(`\n\n${expected}`)
    },
  })
  t.after(() => {
    agent.cancel()
    port.close()
    journal.close()
  })
  port.onEvent = event => {
    if ('lease' in event) agent.nativeEvent(event.kind, event.lease)
  }
  assert.equal((await port.hello()).protocol, 1)
  agent.submit(`Write "${expected}" in Notepad`, preferences.parse({ inspect: true, control: true, allow: ['notepad'] }))
  const until = Date.now() + 25_000
  while (running(agent.state.phase) && agent.state.phase !== 'PAUSED' && Date.now() < until) await delay(75)
  assert.equal(agent.state.phase, 'COMPLETED', agent.state.reply || agent.state.status)
  assert.match(agent.state.reply, /matched exactly/)
  assert.doesNotMatch(JSON.stringify(journal.export()), /Niyantra ready/)
})
