import { test } from 'node:test'
import assert from 'node:assert/strict'
import { preferences, request } from '../packages/contracts'
import { authorize, parseCall, localPlan, tools } from '../packages/policy'
import { calculation } from '../packages/automation/engine'

test('first run grants no desktop, audio or cloud access', () => {
  const initial = preferences.parse({})
  for (const allowed of [initial.inspect, initial.control, initial.cloud, initial.images, initial.microphone, initial.rememberText])
    assert.equal(allowed, false)
  assert.equal(initial.browser, 'off')
  assert.throws(() => authorize(localPlan('Open Notepad'), initial))
})

test('preload requests cannot invoke helper operations or pass raw credentials', () => {
  for (const invalid of [
    { type: 'credential' }, { type: 'arm' }, { type: 'configure', value: 'secret' },
    { type: 'settings', value: { apiKey: 'secret' } }, { type: 'submit', text: ' ' },
    { type: 'submit', text: 'test', approved: true }, { type: 'submit', text: 'x'.repeat(3001) },
  ]) assert.equal(request.safeParse(invalid).success, false)
})

test('registered tools have closed schemas; no shell, unknown parameters or control characters', () => {
  assert.ok(tools.every(tool => tool.function.parameters.additionalProperties === false))
  assert.throws(() => parseCall('run_command', {}))
  assert.throws(() => parseCall('constructor', {}))
  assert.throws(() => parseCall('open_app', { app: 'notepad', arguments: 'file' }))
  assert.throws(() => parseCall('open_app', { app: 'terminal' }))
  assert.throws(() => parseCall('create_note', { text: 'foo\u001bbar' }))
  assert.throws(() => parseCall('create_note', { text: 'x'.repeat(1001) }))
  assert.throws(() => parseCall('calculate', { left: 10, operator: '/', right: 0 }))
})

test('the first milestone is a new draft with exact quoted text, never a partial match', () => {
  const expected = { name: 'create_note', args: { text: 'Niyantra ready' } }
  assert.deepEqual(localPlan('Open Notepad, create a new document, type `Niyantra ready` and leave it unsaved.'), expected)
  assert.deepEqual(localPlan('Write "Niyantra ready" in Notepad'), expected)
  assert.deepEqual(localPlan('Notepad: नमस्ते\r\nHello'), { name: 'create_note', args: { text: 'नमस्ते\nHello' } })
  assert.throws(() => localPlan('Do not open Notepad'))
  assert.throws(() => localPlan('Open Notepad and save over my files'))
})

test('policy applies to nested effects, app exclusions, disclosure and exact changes', () => {
  const prefs = preferences.parse({ inspect: true, control: true, allow: ['calculator'] })
  const draft = localPlan('new note: exact text')
  assert.throws(() => authorize(draft, prefs), /excluded/)
  assert.throws(() => authorize(localPlan('Search for photos'), prefs), /browser/)
  assert.throws(() => authorize(parseCall('inspect_app', { app: 'calculator', question: 'What is visible?' }), prefs))
  assert.throws(() => authorize(parseCall('highlight', { app: 'paint', label: 'zoom' }), prefs))
  assert.match(authorize(draft, { ...prefs, allow: ['notepad'] })!.detail, /exact text/)
})

test('arithmetic maps to only registered calculator controls with an independent numeric answer', () => {
  const plan = localPlan('Calculate 24 × 18')
  assert.equal(plan.name, 'calculate')
  assert.deepEqual(calculation(plan.args), {
    keys: ['clearButton', 'num2Button', 'num4Button', 'multiplyButton', 'num1Button', 'num8Button', 'equalButton'],
    result: 432,
  })
})
