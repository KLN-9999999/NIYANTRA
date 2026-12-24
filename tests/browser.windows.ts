import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chromium } from 'playwright'
import { readResults } from '../packages/automation/browser'

// Exercise real browser navigation and accessible DOM state without issuing any public search.
test('Edge: verify visible results and detect a redirected query using intercepted fixtures', { timeout: 30_000 }, async () => {
  const browser = await chromium.launch({ channel: 'msedge', chromiumSandbox: true })
  try {
    const context = await browser.newContext({ serviceWorkers: 'block' })
    await context.route('**/*', async route => {
      await route.fulfill({
        status: 200, contentType: 'text/html',
        body: `<main><form action="/search"><label>Query <input name="q"></label>
          <button>Search</button></form><ul id="b_results"><li class="b_algo">
          <h2><a href="/fixture">Fixture result</a></h2></li></ul></main>`,
      })
    })
    const page = await context.newPage()
    await page.goto('https://www.bing.com/')
    await page.getByLabel('Query').fill('test task')
    await page.getByRole('button', { name: 'Search' }).click()
    await page.waitForURL('**/search?*')
    assert.deepEqual(await readResults(page, 'test task'), ['Fixture result'])
    await assert.rejects(readResults(page, 'wrong query'), /redirected/)
    await page.getByRole('link').click()
    await page.waitForURL('**/fixture')
    await assert.rejects(readResults(page, 'test task'), /redirected/)
  } finally { await browser.close() }
})
