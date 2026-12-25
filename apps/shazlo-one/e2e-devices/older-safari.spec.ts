import { expect, test, type Browser, type Frame, type Page } from '@playwright/test'
import { describeIssues, layoutIssues } from '../../../test/devices/layout'
import { arrived, oldPlaywright, openOlderSafari } from '../../../test/devices/older'
import { VENDORS } from '../e2e/support/env'
import { DEMO_ADMIN } from '../src/mocks/identity'
import { moduleScreens, shellScreens } from './screens'

// Every Shazlo One screen and Vendors page in Safari 16.4 on an iPhone X and an old iPad: it opens, and
// nothing is covered, cut off or crooked. Newer Safari is in screens.spec.ts and safari.spec.ts.
test.skip(!oldPlaywright, 'OLD_PLAYWRIGHT is not set (docs/device-testing.md)')
test.describe.configure({ mode: 'default', timeout: 120_000 })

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

    // Inside the app, without a reload: the identity mock forgets who is signed in when this engine reloads.
    async function goTo(path: string) {
      await page.evaluate((to) => {
        history.pushState(null, '', to)
        dispatchEvent(new PopStateEvent('popstate'))
      }, path)
    }

    async function expectSound(frame?: Frame) {
      const options = { touch: true, iosZoom: true }
      if (frame) await arrived(frame)
      await test.info().attach('screen', { body: await page.screenshot(), contentType: 'image/png' })
      const issues = await layoutIssues(page, options)
      if (frame) issues.push(...(await layoutIssues(frame, options)))
      expect(describeIssues(issues)).toEqual([])
      expect(errors.splice(0)).toEqual([])
    }

    test('sign in, then home', async () => {
      await page.goto('/sign-in')
      await arrived(page)
      await expectSound()
      await page.getByLabel('Work email').fill(DEMO_ADMIN.email)
      await page.getByLabel('Password', { exact: true }).fill(DEMO_ADMIN.password)
      await page.getByRole('button', { name: 'Sign in', exact: true }).click()
      await page.getByRole('heading', { level: 1, name: /^Good/ }).waitFor()
      await arrived(page)
      await expectSound()
    })

    for (const { name, path, heading } of shellScreens.filter((screen) => screen.path !== '/')) {
      test(name, async () => {
        await goTo(path)
        await page.getByRole('heading', { name: heading }).first().waitFor()
        await arrived(page)
        await expectSound()
      })
    }

    for (const { name, path, open } of moduleScreens) {
      test(`vendors: ${name}`, async () => {
        await goTo(`${VENDORS.basePath}${path}`)
        const frame = (await (await page.waitForSelector('iframe')).contentFrame())!
        // The frame stays from page to page: until it has moved, it shows the last one.
        await frame.waitForURL((url) => url.pathname === path)
        await arrived(frame)
        if (open) {
          await frame.locator(`${open} >> visible=true`).first().click()
          await frame.waitForURL((url) => url.pathname !== path)
          await page.waitForURL((url) => !url.pathname.endsWith(path))
        }
        await expectSound(frame)
      })
    }
  })
}
