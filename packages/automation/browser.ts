import type { Browser, Page } from 'playwright-core'

export async function readResults(page: Page, query: string) {
  const url = new URL(page.url())
  if (url.origin !== 'https://www.bing.com' || url.pathname !== '/search' || url.searchParams.get('q') !== query)
    throw new Error('The browser redirected away from the requested search.')
  const list = page.locator('#b_results li.b_algo h2 a')
  await list.first().waitFor({ state: 'visible', timeout: 7000 })
  return (await list.allInnerTexts()).map(line => line.trim().slice(0, 180)).filter(Boolean).slice(0, 5)
}

// No user profile, debugging port, arbitrary URL, script or form submission is a tool input.
export class BrowserAutomationService {
  private open = new Set<Browser>()

  async search(channel: 'chrome' | 'msedge', query: string, signal: AbortSignal, check: () => Promise<void>) {
    const { chromium } = await import('playwright-core')
    await check()
    signal.throwIfAborted()
    const browser = await chromium.launch({ channel, headless: false, chromiumSandbox: true, timeout: 12_000 })
      .catch(() => { throw new Error('The selected browser could not open. Check its installation and policies.') })
    this.open.add(browser)
    browser.once('disconnected', () => this.open.delete(browser))
    const cancel = () => { void browser.close().catch(() => {}) }
    signal.addEventListener('abort', cancel, { once: true })
    try {
      signal.throwIfAborted()
      const context = await browser.newContext({ acceptDownloads: false, permissions: [], viewport: null })
      const page = await context.newPage()
      await check()
      signal.throwIfAborted()
      const url = new URL('https://www.bing.com/search')
      url.searchParams.set('q', query)
      const response = await page.goto(url.href, { timeout: 15_000, waitUntil: 'domcontentloaded' })
      if (!response?.ok()) throw new Error()
      const titles = await readResults(page, query)
      signal.throwIfAborted()
      if (!titles.length) throw new Error()
      // The successfully opened page remains visible and belongs to the user until the app exits.
      return titles
    } catch {
      if (signal.aborted) cancel()
      throw new Error('Search results could not be verified. Check for a consent or sign-in screen.')
    } finally {
      signal.removeEventListener('abort', cancel)
    }
  }

  close() {
    for (const browser of this.open) void browser.close().catch(() => {})
    this.open.clear()
  }
}
