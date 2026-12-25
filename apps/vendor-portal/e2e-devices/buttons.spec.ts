import { expect, test, type Page } from '@playwright/test'
import { describePresses, pressEverything } from '../../../test/devices/press'
import { DEMO, FROZEN_NOW, savePayout, settle, signIn } from '../e2e/support'
import { signUpPages, signUpTo } from '../e2e/signUp'
import { signedIn } from './screens'

// Everything a seller can press on every screen, pressed: it must do something a person can see, must
// not break the page or lead nowhere, and a dialog it opens must have a way out. device-tests.yml runs
// this once on a phone and once on a laptop: a missing handler is missing in every browser.
const LOST = /We could not find that page|This page did not load/

// Links to the website open in a tab of their own; the test needs only that they open.
test.beforeEach(({ context }) => context.route((url) => url.hostname === 'shazlo.store', (route) => route.fulfill({ body: '' })))

/** The screen under test, not one it sent the seller to; its code arrives after the page. */
async function drawn(page: Page, heading: RegExp) {
  await expect(page.getByRole('heading', { name: heading }).first()).toBeVisible()
  await settle(page)
}

async function pressAll(page: Page, open: () => Promise<Page>, bars = false) {
  test.setTimeout(420_000)
  const { pressed, problems } = await pressEverything(page, { open, lost: LOST, bars })
  await test.info().attach('pressed', { body: pressed.join('\n'), contentType: 'text/plain' })
  expect(describePresses(problems)).toEqual([])
  expect(pressed.length).toBeGreaterThan(0)
  console.log(`${test.info().title}: ${pressed.length} pressed`)
}

for (const [name, path, heading] of [
  ['sign in', '/login', /^Sign in to your seller account$/],
  ['apply', '/signup', /./],
  ['set password', '/set-password#token=invite-kalki-demo', /password/],
  ['forgot password', '/forgot-password', /^Reset your password$/],
  ['confirm email', '/verify-email#token=not-a-real-token', /^Confirm your email$/],
  ['used email link', '/verify-email', /^This link has expired or was already used$/],
] as const) {
  test(`buttons: ${name}`, async ({ page }) => {
    await pressAll(page, async () => {
      // A new address, not a new fragment of the open one: that would keep the page as it was.
      await page.goto('about:blank')
      await page.clock.setFixedTime(FROZEN_NOW)
      await page.goto(path)
      await drawn(page, heading)
      return page
    })
  })
}

for (const title of signUpPages) {
  test(`buttons: apply, ${title}`, async ({ page }) => {
    await pressAll(page, async () => {
      await page.goto('about:blank')
      await page.clock.setFixedTime(FROZEN_NOW)
      await page.goto('/signup')
      // The answers are kept on the device: start from none.
      await page.evaluate(() => sessionStorage.clear())
      await page.evaluate(() => localStorage.clear())
      await page.reload()
      await signUpTo(page, title)
      await settle(page)
      return page
    })
  })
}

for (const { name, path, heading } of signedIn) {
  test(`buttons: ${name}`, async ({ page }) => {
    await pressAll(
      page,
      async () => {
        await signIn(page, path)
        await drawn(page, heading)
        return page
      },
      path === '/',
    )
  })
}

// The demo store has no payout yet, and without one a seller is sent to Payouts instead of these.
for (const [name, link, heading] of [
  ['new product', 'Add product', /^(New product|Photos)$/],
  ['bulk import', 'Bulk import', /^Bulk import$/],
] as const) {
  test(`buttons: ${name}`, async ({ page }) => {
    await pressAll(page, async () => {
      await signIn(page, '/payouts')
      await savePayout(page)
      const back = page.getByRole('banner').getByRole('link', { name: /^Back/ })
      if (await back.isVisible()) await back.click()
      await page.getByRole('link', { name: /^Products/ }).first().click()
      await page.getByRole('main').getByRole('link', { name: link }).click()
      // The import opens over the products, which are drawn first.
      if (link === 'Bulk import') await expect(page.getByRole('dialog', { name: 'Bulk import' })).toBeVisible()
      await drawn(page, heading)
      return page
    })
  })
}

test('buttons: product editor', async ({ page }) => {
  await pressAll(page, async () => {
    await signIn(page, '/products')
    await page.getByRole('link', { name: /Ajrakh Block-Print Kurta/ }).first().click()
    await expect(page.getByRole('heading', { name: /^(Ajrakh Block-Print Kurta|Photos)$/ }).first()).toBeVisible()
    await settle(page)
    return page
  })
})

// A phone shows the editor one step at a time; step 1 is pressed above.
for (const step of [2, 3, 4]) {
  test(`buttons: product editor, step ${step}`, async ({ page, isMobile }) => {
    test.skip(!isMobile, 'a laptop has every part on one page')
    await pressAll(page, async () => {
      await signIn(page, '/products')
      await page.getByRole('link', { name: /Ajrakh Block-Print Kurta/ }).first().click()
      for (let n = 1; n < step; n += 1) {
        await expect(page.getByText(`Step ${n} of 4`)).toBeVisible()
        await page.getByRole('button', { name: 'Next', exact: true }).click()
      }
      await expect(page.getByText(`Step ${step} of 4`)).toBeVisible()
      await settle(page)
      return page
    })
  })
}

test('signs in with Enter, without the button', async ({ page }) => {
  await page.goto('/login')
  await page.getByLabel('Work email').fill(DEMO.email)
  await page.getByLabel('Password', { exact: true }).fill(DEMO.password)
  await page.keyboard.press('Enter')
  await page.waitForURL((url) => url.pathname === '/')
})
