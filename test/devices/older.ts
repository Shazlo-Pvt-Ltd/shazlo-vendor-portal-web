/**
 * Safari 16.4, the last one an iPhone 8 or X (iOS 16) gets, for the screens and their layout. Its
 * engine comes from the Playwright release of its time, which cannot share a runner with today's: the
 * specs drive it through that release's own library and keep to what both have. OLD_PLAYWRIGHT names
 * the folder it is installed in; without it the specs are skipped (docs/device-testing.md).
 */
import { createRequire } from 'node:module'
import { join } from 'node:path'
import type { Browser, BrowserContextOptions, Frame, Page, BrowserType } from '@playwright/test'

export const oldPlaywright = process.env.OLD_PLAYWRIGHT

export async function openOlderSafari(options: BrowserContextOptions): Promise<{ browser: Browser; page: Page; errors: string[] }> {
  const { webkit } = createRequire(join(oldPlaywright!, 'package.json'))('playwright-core') as { webkit: BrowserType }
  const browser = await webkit.launch(process.env.OLD_WEBKIT ? { executablePath: process.env.OLD_WEBKIT } : {})
  const context = await browser.newContext({ locale: 'en-IN', timezoneId: 'Asia/Kolkata', ...options })
  // For the layout check only, which asks for it; the app does not. Safari has had it since 17.4.
  await context.addInitScript(() => {
    Element.prototype.checkVisibility ??= function (this: Element) {
      if (!this.isConnected || getComputedStyle(this).visibility !== 'visible') return false
      const shown = (el: Element | null): boolean => !el || (getComputedStyle(el).display !== 'none' && getComputedStyle(el).opacity !== '0' && shown(el.parentElement))
      return shown(this)
    }
  })
  const page = await context.newPage()
  const errors: string[] = []
  // A page left while it loads reports the files it gave up on; what is missing in Safari 16 is a TypeError by name.
  page.on('pageerror', (error) => /is not a function|undefined is not|Can't find variable|SyntaxError/.test(String(error)) && errors.push(String(error)))
  return { browser, page, errors }
}

/** Until the page (or frame) shows a heading and nothing is loading or moving. */
export async function arrived(target: Page | Frame): Promise<void> {
  const ready = () =>
    target
      .evaluate(() => {
        const heading = document.querySelector('main h1, main h2, h1')
        const loading = document.querySelector('[aria-busy="true"], .MuiSkeleton-root, [role="progressbar"]:not([aria-valuenow])')
        return Boolean(heading) && !loading && document.fonts.status === 'loaded' && document.getAnimations().every((a) => a.playState !== 'running')
      })
      .catch(() => false)
  for (const end = Date.now() + 30_000; Date.now() < end; await new Promise((done) => setTimeout(done, 200))) if (await ready()) return
  throw new Error('The page did not finish loading in 30 seconds')
}
