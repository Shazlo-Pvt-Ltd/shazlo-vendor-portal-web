import { expect, test, type Frame, type Page } from '@playwright/test'
import { describePresses, pressEverything } from '../../../test/devices/press'
import { VENDORS } from '../e2e/support/env'
import { moduleFrame, moduleIframe, submitSignIn } from '../e2e/support/shell'
import { DEMO_ADMIN } from '../src/mocks/identity'

// Everything an admin can press on every screen of the shell and the Vendors module, pressed: see
// apps/vendor-portal/e2e-devices/buttons.spec.ts.
const LOST = /We could not find that page|This page did not load|Not found/

// Links to the website open in a tab of their own; the test needs only that they open.
test.beforeEach(({ context }) => context.route((url) => url.hostname === 'shazlo.store', (route) => route.fulfill({ body: '' })))

async function signedInAt(page: Page, path: string) {
  await page.goto('/sign-in')
  const home = page.getByRole('heading', { level: 1, name: /^Good/ })
  // Signed in already, by an earlier opening of this screen.
  await expect(home.or(page.getByLabel('Work email'))).toBeVisible()
  if (!(await home.isVisible())) await submitSignIn(page, DEMO_ADMIN.email, DEMO_ADMIN.password)
  await expect(home).toBeVisible()
  if (path !== '/') await page.goto(path)
}

async function pressAll(page: Page, open: () => Promise<Page | Frame>, { bars = false, skip }: { bars?: boolean; skip?: RegExp } = {}) {
  test.setTimeout(420_000)
  const { pressed, problems } = await pressEverything(page, { open, lost: LOST, bars, skip })
  await test.info().attach('pressed', { body: pressed.join('\n'), contentType: 'text/plain' })
  expect(describePresses(problems)).toEqual([])
  expect(pressed.length).toBeGreaterThan(0)
  console.log(`${test.info().title}: ${pressed.length} pressed`)
}

test('buttons: sign in', async ({ page }) => {
  await pressAll(page, async () => {
    await page.goto('/sign-in')
    await expect(page.getByLabel('Work email')).toBeVisible()
    return page
  })
})

for (const [name, path] of [
  ['home and the bars', '/'],
  ['admins and roles', '/admins'],
  ['change password', '/change-password'],
  ['a module page in the bars', `${VENDORS.basePath}/queue`],
] as const) {
  test(`buttons: ${name}`, async ({ page }) => {
    await pressAll(
      page,
      async () => {
        await signedInAt(page, path)
        // A module names its own page, inside the frame.
        await expect((path.startsWith(VENDORS.basePath) ? moduleFrame(page) : page).getByRole('heading').first()).toBeAttached()
        await expect(page.locator('[aria-busy="true"]')).toHaveCount(0)
        return page
      },
      { bars: path === '/' || path.startsWith(VENDORS.basePath) },
    )
  })
}

for (const [name, path, row] of [
  ['dashboard', '/dashboard'],
  ['review queue', '/queue'],
  ['vendor list', '/vendors'],
  ['publishing', '/publishing'],
  ['orders', '/orders'],
  ['an order', '/orders', 'a[href*="/orders/0a0d"]'],
  ['a product review', '/queue', 'a[href*="/review/product/"]'],
  ['a brand page review', '/queue', 'a[href*="/review/brand/"]'],
  ['a vendor', '/vendors', 'a[href*="/vendors/"]'],
] as const) {
  test(`buttons: vendors, ${name}`, async ({ page }) => {
    const open = async () => {
      await signedInAt(page, `${VENDORS.basePath}${path}`)
      const inFrame = moduleFrame(page)
      await expect(inFrame.getByRole('heading').first()).toBeVisible()
      await expect(inFrame.locator('[aria-busy="true"]')).toHaveCount(0)
      if (row) {
        await inFrame.locator(row).filter({ visible: true }).first().click()
        await expect(page).not.toHaveURL(new RegExp(`${path}$`))
        await expect(inFrame.getByRole('heading').first()).toBeVisible()
        await expect(inFrame.locator('[aria-busy="true"]')).toHaveCount(0)
      }
      return (await (await moduleIframe(page).elementHandle())!.contentFrame())!
    }
    // The frame may not open a tab, so the vendor's own link does nothing: github.com/Shazlo-Pvt-Ltd/shazlo-vendor-portal-web/issues/468
    await pressAll(page, open, { skip: /opens in a new tab/ })
  })
}
