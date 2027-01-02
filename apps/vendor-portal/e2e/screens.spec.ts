import { expect, test } from '@playwright/test'
import { expectAccessible, expectNoHorizontalScroll, freezeTime, savePayout, settle, signIn } from './support'

// Every screen at 1440 px and 390 px: renders its heading, passes axe, never scrolls sideways,
// and matches its screenshot.

const signedOut = [
  { name: 'v01-sign-in', path: '/login', heading: 'Sign in to your seller account' },
  { name: 'v02-apply', path: '/signup', heading: 'Apply to sell' },
  { name: 'v03-set-password', path: '/set-password#token=invite-kalki-demo', heading: 'Set your password' },
  { name: 'forgot-password', path: '/forgot-password', heading: 'Reset your password' },
  { name: 'verify-email-used-link', path: '/verify-email', heading: 'This link has expired or was already used' },
]

const signedIn = [
  // Phones get the calmer Home (spec §4); 1440 px keeps the Build 2 Overview.
  { name: 'v04-overview', path: '/', heading: 'Home' },
  { name: 'v05-brand-page', path: '/brand', heading: 'Brand page' },
  { name: 'v06-products', path: '/products', heading: 'Products' },
  // Product ids are uuids made by the mock, so the editor is opened from the list.
  // Phones edit one step at a time, so the heading there is the first step.
  { name: 'v07-product-editor', path: '/products', open: /Ajrakh Block-Print Kurta/, heading: /^(Ajrakh Block-Print Kurta|Photos)$/ },
  // Products can be added only once a payout is saved: save one, then open Bulk import from Products.
  { name: 'v08-bulk-import', path: '/payouts', withPayout: true, heading: 'Bulk import' },
  { name: 'v09-review-status', path: '/review', heading: 'Review status' },
  { name: 'store', path: '/store', heading: 'Store' },
  { name: 'store-details', path: '/store/details', heading: 'Store details' },
  { name: 'store-details-payout', path: '/store/details/payout', heading: 'Payouts' },
  { name: 'payouts', path: '/payouts', heading: 'Payouts' },
  { name: 'account', path: '/account', heading: 'Account' },
  { name: 'change-password', path: '/account/password', heading: 'Change password' },
  { name: 'team', path: '/team', heading: 'Team' },
  { name: 'orders', path: '/orders', heading: 'Orders' },
  // The demo seed's order ids are fixed (src/mocks/orders.ts).
  { name: 'order-detail', path: '/orders/00000000-0000-4000-9000-000000000001', heading: 'Order SZ-10231' },
]

for (const screen of signedOut) {
  test(`${screen.name} renders, is accessible and matches its screenshot`, async ({ page }, testInfo) => {
    await freezeTime(page)
    await page.goto(screen.path)
    await expect(page.getByRole('heading', { level: 1, name: screen.heading })).toBeVisible()
    await settle(page)
    await expectNoHorizontalScroll(page)
    await expectAccessible(page, testInfo)
    await expect(page).toHaveScreenshot(`${screen.name}.png`, { fullPage: true })
  })
}

for (const screen of signedIn) {
  test(`${screen.name} renders, is accessible and matches its screenshot`, async ({ page }, testInfo) => {
    // Demo mode keeps its data in page memory, so a reload signs out: sign in straight to the page.
    await signIn(page, screen.path)
    if ('open' in screen && screen.open) await page.getByRole('link', { name: screen.open }).first().click()
    if ('withPayout' in screen && screen.withPayout) {
      await savePayout(page)
      // On phones Payouts is a full-screen task: Back leads to the tab bar.
      const back = page.getByRole('banner').getByRole('link', { name: /^Back/ })
      if (await back.isVisible()) await back.click()
      await page.getByRole('link', { name: /^Products/ }).first().click()
      await page.getByRole('main').getByRole('link', { name: 'Bulk import' }).click()
      await page.waitForURL((url) => url.pathname === '/products/import')
      // Opened by a link, the dialog fades in: let it finish before axe measures contrast.
      await expect(page.getByRole('dialog', { name: 'Bulk import' })).toBeVisible()
      await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== 'running'))
    }
    await expect(page.getByRole('heading', { name: screen.heading }).first()).toBeVisible()
    await settle(page)
    await expectNoHorizontalScroll(page)
    await expectAccessible(page, testInfo)
    await expect(page).toHaveScreenshot(`${screen.name}.png`, { fullPage: true })
  })
}

test('review status shows all four tabs on a phone without swiping', async ({ page }) => {
  await signIn(page, '/review')
  // The counts make the tabs wider, so measure once they are in.
  await expect(page.getByRole('tab', { name: /^Approved \d/ })).toBeVisible()
  await settle(page)
  for (const width of [390, 360]) {
    await page.setViewportSize({ width, height: 844 })
    const hidden = await page.getByRole('tablist').evaluate((list) => list.parentElement!.scrollWidth - list.parentElement!.clientWidth)
    expect(hidden, `${width} px`).toBeLessThanOrEqual(0)
  }
})
