/**
 * Playwright's `test`, except with DEVICE_TARGET=android: there every page opens in real Chrome on
 * the Android device adb is connected to (an emulator in CI), so the same specs run on it. The
 * device reaches this machine's servers through `adb reverse` (docs/device-testing.md).
 */
import { execFileSync } from 'node:child_process'
import { writeFile } from 'node:fs/promises'
import { _android, test as base, type BrowserContext, type Page, type TestInfo } from '@playwright/test'
import { onAndroid } from './matrix'

/** Playwright keeps no pictures of a browser it did not start: what the phone showed when a test failed. */
async function attachWhatItShowed(page: Page, testInfo: TestInfo) {
  // Files, not only attachments: those are in the HTML report alone, and CI keeps test-results.
  const keep = async (name: string, picture: Buffer) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, picture)
    await testInfo.attach(`the ${name} when it failed`, { path, contentType: 'image/png' })
  }
  await keep('page', await page.screenshot())
  // The glass itself: Android's own prompts lie over the page, and the page does not know.
  await keep('phone', execFileSync('adb', ['exec-out', 'screencap', '-p'], { maxBuffer: 32 * 1024 * 1024 }))
  const seen = await page.evaluate(() => {
    const view = window.visualViewport
    return {
      address: location.href,
      window: { width: innerWidth, height: innerHeight, scrolled: scrollY, page: document.documentElement.scrollHeight },
      // Smaller than the window, or moved down in it: the on-screen keyboard is open.
      seen: view && { width: view.width, height: view.height, top: view.offsetTop, scale: view.scale },
      focus: document.activeElement?.outerHTML.slice(0, 200),
      text: document.body.innerText.slice(0, 1000),
    }
  })
  console.log(`${testInfo.title} failed on: ${JSON.stringify(seen)}`)
}

const androidTest = base.extend<object, { phone: BrowserContext }>({
  phone: [
    // Playwright reads a fixture's needs from this pattern, so it stays although it is empty.
    // eslint-disable-next-line no-empty-pattern
    async ({}, use) => {
      const [device] = await _android.devices()
      if (!device) throw new Error('No Android device: start an emulator or connect a phone, and check `adb devices`')
      const phone = await device.launchBrowser({ locale: 'en-IN', timezoneId: 'Asia/Kolkata' })
      await use(phone)
      await phone.close()
      await device.close()
    },
    { scope: 'worker', timeout: 120_000 },
  ],
  context: async ({ phone }, use) => use(phone),
  page: async ({ phone, baseURL }, use, testInfo) => {
    const page = await phone.newPage()
    // One browser runs every test, so each starts signed out, as a fresh context would be.
    if (baseURL) {
      const cdp = await phone.newCDPSession(page)
      await cdp.send('Storage.clearDataForOrigin', { origin: new URL(baseURL).origin, storageTypes: 'cookies,local_storage,indexeddb' })
      await cdp.detach()
    }
    // The phone's context was opened without this config's baseURL.
    const goto = page.goto.bind(page)
    page.goto = (url, options) => goto(new URL(url, baseURL).href, options)
    // Playwright's clock needs a page made after it was installed; Chrome 113 opens the tab before that.
    await goto('about:blank')
    await use(page)
    if (testInfo.status !== testInfo.expectedStatus) await attachWhatItShowed(page, testInfo).catch(() => {})
    await page.close()
  },
})

export const test = onAndroid ? androidTest : base
