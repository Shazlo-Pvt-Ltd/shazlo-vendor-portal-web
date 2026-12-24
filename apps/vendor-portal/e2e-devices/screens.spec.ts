import { expect, type Page, type TestInfo } from '@playwright/test'
import { layoutIssues } from '../../../test/devices/layout'
import { deviceNamed } from '../../../test/devices/matrix'
import { report } from '../../../test/devices/report'
import { test } from '../../../test/devices/test'
import { expectAccessible, freezeTime, savePayout, settle, signIn } from '../e2e/support'

// Every seller screen on every device in test/devices/matrix.ts, in demo mode: it opens, nothing is
// covered, cut off, crooked or too small to press, and there is a way to somewhere else.

const signedOut = [
  { name: 'sign in', path: '/login', heading: 'Sign in to your seller account' },
  { name: 'apply', path: '/signup', heading: 'Apply to sell' },
  { name: 'set password', path: '/set-password#token=invite-kalki-demo', heading: 'Set your password' },
  { name: 'forgot password', path: '/forgot-password', heading: 'Reset your password' },
  { name: 'used email link', path: '/verify-email#token=not-a-real-token', heading: 'This link has expired or was already used' },
]

const signedIn = [
  { name: 'home', path: '/', heading: /^(Overview|Home)$/ },
  { name: 'brand page', path: '/brand', heading: 'Brand page' },
  { name: 'products', path: '/products', heading: 'Products' },
  { name: 'review status', path: '/review', heading: 'Review status' },
  { name: 'store', path: '/store', heading: 'Store' },
  { name: 'store details', path: '/store/details', heading: 'Store details' },
  { name: 'store: delivery', path: '/store/details/delivery', heading: 'Delivery' },
  { name: 'store: returns', path: '/store/details/returns', heading: 'Returns' },
  { name: 'store: business details', path: '/store/details/business', heading: 'Business details' },
  { name: 'payouts', path: '/payouts', heading: 'Payouts' },
  { name: 'account', path: '/account', heading: 'Account' },
  { name: 'change password', path: '/account/password', heading: 'Change password' },
  { name: 'help', path: '/help', heading: 'Help & support' },
  { name: 'team', path: '/team', heading: 'Team' },
]

async function expectSoundLayout(page: Page, testInfo: TestInfo) {
  const { touch, ios } = deviceNamed(testInfo.project.name)
  await settle(page)
  // Dialogs and phone steps fade in; a moving box measures wrong.
  await page.waitForFunction(() => document.getAnimations().every((animation) => animation.playState !== 'running'))
  const screen = await page.screenshot()
  await report(testInfo, 'portal', await layoutIssues(page, { touch, iosZoom: ios }), screen)
}

for (const screen of signedOut) {
  test(`${screen.name}`, async ({ page }, testInfo) => {
    await freezeTime(page)
    await page.goto(screen.path)
    await expect(page.getByRole('heading', { level: 1, name: screen.heading })).toBeVisible()
    await expectSoundLayout(page, testInfo)
    await expectAccessible(page, testInfo)
  })
}

for (const screen of signedIn) {
  test(`${screen.name}`, async ({ page }, testInfo) => {
    await signIn(page, screen.path)
    await expect(page.getByRole('heading', { name: screen.heading }).first()).toBeVisible()
    await expectSoundLayout(page, testInfo)
    await expectAccessible(page, testInfo)
    // A way out of every screen: the tab bar, the side navigation or a Back link.
    const ways = page.getByRole('navigation').getByRole('link').or(page.getByRole('link', { name: /^Back/ }))
    await expect(ways.filter({ visible: true }).first()).toBeVisible()
  })
}

test('product editor', async ({ page }, testInfo) => {
  await signIn(page, '/products')
  await page.getByRole('link', { name: /Ajrakh Block-Print Kurta/ }).first().click()
  await expect(page.getByRole('heading', { name: /^(Ajrakh Block-Print Kurta|Photos)$/ }).first()).toBeVisible()
  await expectSoundLayout(page, testInfo)
  await expectAccessible(page, testInfo)
})

test('bulk import', async ({ page }, testInfo) => {
  await signIn(page, '/payouts')
  await savePayout(page)
  const back = page.getByRole('banner').getByRole('link', { name: /^Back/ })
  if (await back.isVisible()) await back.click()
  await page.getByRole('link', { name: /^Products/ }).first().click()
  await page.getByRole('main').getByRole('link', { name: 'Bulk import' }).click()
  await expect(page.getByRole('dialog', { name: 'Bulk import' })).toBeVisible()
  await expectSoundLayout(page, testInfo)
  await expectAccessible(page, testInfo)
})
