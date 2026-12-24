import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { _electron as electron } from 'playwright'
import type { Bridge } from '../packages/contracts'

test('E01: real Electron, isolated profile, live Windows helper and fail-closed controls', { timeout: 120_000 }, async t => {
  const profile = await mkdtemp(join(tmpdir(), 'niyantra-smoke-'))
  const executablePath = process.env.NIYANTRA_CANDIDATE
  const app = await electron.launch({
    executablePath,
    args: [...(!executablePath ? [resolve('.')] : []), `--user-data-dir=${profile}`],
    timeout: 30_000,
  })
  t.after(async () => {
    await app.close()
    await rm(profile, { recursive: true, force: true, maxRetries: 4 })
  })
  const page = await app.firstWindow({ timeout: 45_000 }).catch(async err => {
    const status = await app.evaluate(({ app, BrowserWindow }) => ({
      ready: app.isReady(), path: app.getAppPath(),
      windows: BrowserWindow.getAllWindows().map(window => ({ title: window.getTitle(), url: window.webContents.getURL() })),
    }))
    throw new Error(`No renderer: ${JSON.stringify(status)}`, { cause: err })
  })
  page.setDefaultTimeout(15_000)
  const errors: string[] = []
  page.on('pageerror', err => errors.push(err.message))
  page.on('console', message => {
    if (message.type() === 'error') errors.push(message.text())
  })
  await page.getByRole('heading', { name: 'What can I do for you?' }).waitFor().catch(async err => {
    throw new Error(`Application did not reach idle: ${await page.locator('body').innerText()} ${errors.join(', ')}`, { cause: err })
  })
  const session = await app.evaluate(({ app }) => app.getPath('userData'))
  assert.equal(resolve(session).toLowerCase(), resolve(profile).toLowerCase(), 'must not touch personal history')
  const initial = await page.evaluate(() => (window.niyantra as Bridge).request({ type: 'snapshot' }))
  assert.equal(initial.native, true, initial.problem)
  assert.equal(initial.task.phase, 'IDLE')
  assert.equal(initial.task.capturing, false)
  assert.equal(initial.voice.input, 'IDLE')
  assert.equal(initial.preferences.inspect, false)
  assert.equal(initial.preferences.control, false)
  assert.equal(await page.evaluate(() => 'require' in window || 'process' in window), false)
  assert.equal(await page.evaluate(async () => {
    try { await window.niyantra.request({ type: 'credential' } as never); return false }
    catch { return true }
  }), true)
  await page.evaluate(() => document.fonts.ready)
  await mkdir('artifacts/screenshots', { recursive: true })
  await page.screenshot({ path: 'artifacts/screenshots/desktop.png' })
  await page.getByRole('button', { name: 'Draft a note' }).click()
  assert.equal(await page.locator('textarea').inputValue(), 'Write "Niyantra ready" in Notepad')
  await page.getByRole('button', { name: 'Run task' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByText('Set up this task').waitFor()
  assert.equal(await dialog.getByRole('button', { name: 'Save and continue' }).isDisabled(), true)
  await page.keyboard.press('Escape')
  await dialog.waitFor({ state: 'detached' })
  assert.equal((await page.evaluate(() => window.niyantra.request({ type: 'snapshot' }))).task.phase, 'IDLE')
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await dialog.getByRole('button', { name: 'Privacy' }).click()
  await dialog.getByRole('combobox').selectOption('30')
  await dialog.getByRole('button', { name: 'Save settings' }).click()
  await dialog.waitFor({ state: 'detached' })
  assert.equal((await page.evaluate(() => window.niyantra.request({ type: 'snapshot' }))).preferences.retentionDays, 30)
  await page.getByRole('button', { name: 'History' }).click()
  await dialog.getByText('No tasks yet').waitFor()
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: 'Activity' }).click()
  await page.getByText('No active task').waitFor()
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(680, 560))
  await page.waitForFunction(() => innerWidth <= 700)
  await page.getByRole('button', { name: 'Close activity' }).click()
  assert.equal(await page.evaluate(() => document.body.scrollWidth <= innerWidth), true)
  assert.deepEqual(errors, [])
})
