import { expect, test, type Browser, type Page } from '@playwright/test'
import { describeIssues, layoutIssues } from '../../../test/devices/layout'
import { arrived, oldPlaywright, openOlderSafari } from '../../../test/devices/older'
import { DEMO } from '../e2e/support'
import { signedIn, signedOut } from './screens'

// Every seller screen in Safari 16.4 on an iPhone X and an old iPad: it opens, and nothing is covered,
// cut off or crooked. Newer Safari is in screens.spec.ts and safari.spec.ts.
test.skip(!oldPlaywright, 'OLD_PLAYWRIGHT is not set (docs/device-testing.md)')
test.describe.configure({ mode: 'default', timeout: 90_000 })

for (const { device, viewport } of [
  { device: 'iPhone X', viewport: { width: 375, height: 812 } },
  { device: 'old iPad, on its side', viewport: { width: 1024, height: 768 } },
]) {
  test.describe(device, () => {
    let browser: Browser
    let page: Page
    let errors: string[]

    test.beforeAll(async ({ baseURL }) => {
      ;({ browser, page, errors } = await openOlderSafari({ viewport, hasTouch: true, baseURL }))
    })
    test.afterAll(() => browser?.close())

    async function expectSound(heading: string | RegExp) {
      await arrived(page)
      const headings = await page.locator('h1, h2').allTextContents()
      expect(headings.some((text) => (typeof heading === 'string' ? text === heading : heading.test(text))), `${heading} among ${headings.join(' | ')}`).toBe(true)
      await test.info().attach('screen', { body: await page.screenshot(), contentType: 'image/png' })
      expect(describeIssues(await layoutIssues(page, { touch: true, iosZoom: true }))).toEqual([])
      expect(errors.splice(0)).toEqual([])
    }

    for (const { name, path, heading } of signedOut) {
      test(name, async () => {
        await page.goto(path)
        await expectSound(heading)
      })
    }

    for (const { name, path, heading } of signedIn) {
      test(name, async () => {
        // The demo forgets on a reload, so every screen starts with signing in.
        await page.goto(path === '/' ? '/login' : `/login?next=${encodeURIComponent(path)}`)
        await page.getByLabel('Work email').fill(DEMO.email)
        await page.getByLabel('Password', { exact: true }).fill(DEMO.password)
        await page.getByRole('button', { name: 'Sign in' }).click()
        await page.waitForURL((url) => url.pathname === path)
        await expectSound(heading)
      })
    }
  })
}
