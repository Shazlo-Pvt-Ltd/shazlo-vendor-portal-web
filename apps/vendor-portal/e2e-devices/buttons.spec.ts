import { expect, test, type Page } from '@playwright/test'
import { describePresses, pressEverything } from '../../../test/devices/press'
import { DEMO, FROZEN_NOW, settle, signIn } from '../e2e/support'

// Everything a seller can press on every screen, pressed: it must do something a person can see, must
// not break the page or lead nowhere, and a dialog it opens must have a way out. device-tests.yml runs
// this once on a phone and once on a laptop: a missing handler is missing in every browser.
const LOST = /We could not find that page|This page did not load/

// Links to the website open in a tab of their own; the test needs only that they open.
test.beforeEach(({ context }) => context.route((url) => url.hostname === 'shazlo.store', (route) => route.fulfill({ body: '' })))

/** Each screen's code arrives after the page: nothing is there to press until its heading is. */
async function drawn(page: Page) {
  await expect(page.getByRole('heading').first()).toBeVisible()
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

for (const [name, path] of [
  ['sign in', '/login'],
  ['apply', '/signup'],
  ['set password', '/set-password#token=invite-kalki-demo'],
  ['forgot password', '/forgot-password'],
  ['used email link', '/verify-email#token=not-a-real-token'],
] as const) {
  test(`buttons: ${name}`, async ({ page }) => {
    await pressAll(page, async () => {
      // A new address, not a new fragment of the open one: that would keep the page as it was.
      await page.goto('about:blank')
      await page.clock.setFixedTime(FROZEN_NOW)
      await page.goto(path)
      await drawn(page)
      return page
    })
  })
}

for (const [name, path] of [
  ['home and the bars', '/'],
  ['brand page', '/brand'],
  ['products', '/products'],
  ['new product', '/products/new'],
  ['bulk import', '/products/import'],
  ['review status', '/review'],
  ['store', '/store'],
  ['store details', '/store/details'],
  ['pickup address', '/store/details/pickup'],
  ['payouts', '/payouts'],
  ['account', '/account'],
  ['change password', '/account/password'],
  ['help', '/help'],
  ['team', '/team'],
] as const) {
  test(`buttons: ${name}`, async ({ page }) => {
    await pressAll(
      page,
      async () => {
        await signIn(page, path)
        await drawn(page)
        // On a laptop this is a dialog, which comes after the list of products behind it.
        if (path === '/products/import') await expect(page.getByRole('heading', { name: 'Bulk import' })).toBeVisible()
        return page
      },
      path === '/',
    )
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

test('signs in with Enter, without the button', async ({ page }) => {
  await page.goto('/login')
  await page.getByLabel('Work email').fill(DEMO.email)
  await page.getByLabel('Password', { exact: true }).fill(DEMO.password)
  await page.keyboard.press('Enter')
  await page.waitForURL((url) => url.pathname === '/')
})
