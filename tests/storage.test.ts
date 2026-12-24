import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Journal } from '../packages/storage'

test('SQLite history excludes instructions, responses and tool arguments by default', () => {
  const history = new Journal(':memory:')
  const id = randomUUID()
  history.begin(id, 'do not retain my private instruction')
  history.turn(id, 'assistant', 'sensitive answer')
  history.record(id, { phase: 'EXECUTING', at: Date.now(), message: 'Opening Notepad', level: 'step' })
  history.record(id, { phase: 'COMPLETED', at: Date.now(), message: 'Verified', level: 'verified', duration: 23.8 })
  assert.equal(history.list('notepad')[0].activities[1].duration, 24)
  assert.equal(history.list('private').length, 0)
  assert.doesNotMatch(JSON.stringify(history.export()), /private instruction|sensitive answer/)
  assert.throws(() => history.record(id, { phase: 'EXECUTING', at: Date.now(), message: 'Late', level: 'step' }))
  history.close()
})

test('restart marks unfinished work unknown and never replays it', t => {
  const directory = mkdtempSync(join(tmpdir(), 'niyantra-history-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const file = join(directory, 'test.sqlite')
  const id = randomUUID()
  const first = new Journal(file)
  first.begin(id, 'notepad')
  first.record(id, { phase: 'EXECUTING', at: Date.now(), message: 'Opening Notepad', level: 'step' })
  first.close()
  const restored = new Journal(file)
  assert.equal(restored.list()[0].phase, 'FAILED')
  assert.equal(restored.list()[0].activities.at(-1)?.level, 'warning')
  restored.close()
})

test('opt-in search, delete and retention cover turns, decisions, usage and history', () => {
  const history = new Journal(':memory:')
  history.save({ ...history.settings(), rememberText: true, retentionDays: 1 })
  const ids = [randomUUID(), randomUUID()]
  for (const id of ids) {
    history.begin(id, 'Known title')
    history.turn(id, 'assistant', 'matching answer')
    history.record(id, { at: Date.now(), phase: 'CANCELLED', level: 'approval', message: 'Denied' })
    history.usage(id, { model: 'test', inputTokens: 2, durationMs: 4 })
  }
  assert.equal(history.list('matching answer').length, 2)
  history.remove(ids[0])
  assert.equal(history.export().turns.length, 2)
  assert.equal(history.export().usage.length, 1)
  history.prune(Date.now() + 86_401_000)
  assert.deepEqual(history.export(), { sessions: [], turns: [], usage: [] })
  history.usage(null, { model: 'test', durationMs: 1 })
  history.clear()
  assert.equal(history.export().usage.length, 0)
  history.close()
})
