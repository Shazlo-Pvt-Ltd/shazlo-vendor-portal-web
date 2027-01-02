import { expect, test } from '@playwright/test'
import { DEMO, freezeTime, signIn } from './support'
import { CHECK_ANSWERS, signUpTo } from './signUp'

// The seller journeys from the roadmap's definition of done, end to end in a real browser.

// A 1×1 PNG, enough for the mock upload to accept as a photo.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')

test('a new brand applies to sell in seven short steps', async ({ page }) => {
  await freezeTime(page)
  await page.goto('/signup')
  await signUpTo(page, CHECK_ANSWERS)
  await page.getByRole('button', { name: 'Send application' }).click()
  await expect(page.getByRole('heading', { name: 'Application received' })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Confirm your email' })).toBeVisible()
  await expect(page.getByText(/We sent an email to meera@neelindigo\.in/)).toBeVisible()
})

test('a seller fixes a sent-back product and resubmits it', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name === 'mobile', 'Same flow; the desktop run covers it')
  await signIn(page)
  await expect(page.getByRole('alert').filter({ hasText: '2 products were sent back' })).toBeVisible()
  await page.getByRole('link', { name: 'See feedback' }).or(page.getByRole('button', { name: 'See feedback' })).click()
  await page.getByRole('link', { name: 'Fix and resubmit Ajrakh Block-Print Kurta' }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Ajrakh Block-Print Kurta' })).toBeVisible()
  await expect(page.getByLabel('Add back photo')).toBeVisible()

  // The back photo fills the empty Back slot; three try-on photos make five.
  const png = (name: string) => ({ name, mimeType: 'image/png', buffer: PNG })
  await page.getByLabel('Product photo files').setInputFiles(png('back.png'))
  await expect(page.getByAltText('Back photo')).toBeVisible()
  await page.getByLabel('Try-on photo files').setInputFiles([png('t3.png'), png('t4.png'), png('t5.png')])
  await expect(page.getByText('9 of 9 added')).toBeVisible()

  // The demo store has no payout details yet, so sending lists that first.
  await page.getByRole('button', { name: 'Send for review again' }).click()
  await page.getByRole('link', { name: 'Store details: Finish your store details first.' }).click()
  await page.getByRole('region', { name: 'Payouts' }).getByRole('link', { name: 'Change Payouts' }).click()
  await page.getByRole('radio', { name: 'UPI ID' }).check()
  await page.getByRole('textbox', { name: 'UPI ID' }).fill('kiran@okhdfcbank')
  // Changing where the money goes asks for the password again (vendor-api issue 381).
  await page.getByLabel('Your Shazlo password').fill(DEMO.password)
  await page.getByRole('button', { name: 'Save' }).click()
  await expect(page.getByText('Your store details are complete. You can send products for review.')).toBeVisible()

  // Back to the product through the app: a reload would sign out of the demo.
  await page.getByRole('navigation', { name: 'Seller sections' }).getByRole('link', { name: /^Products/ }).click()
  await page.getByRole('link', { name: /Ajrakh Block-Print Kurta/ }).first().click()
  await page.getByRole('button', { name: 'Send for review again' }).click()
  await expect(page.getByText(/Sent for review/).first()).toBeVisible()
})

test('a seller edits the brand page draft and sends it for review', async ({ page }) => {
  await signIn(page, '/brand')
  const story = page.getByRole('textbox', { name: /^Story/ })
  await story.fill('We work with Ajrakh printers in Kutch and dye every metre by hand.')
  // The brand page has no tagline any more.
  await expect(page.getByRole('textbox', { name: /^Tagline/ })).toHaveCount(0)
  await expect(page.getByText(/Saved · /).first()).toBeVisible({ timeout: 10_000 })
  await page.getByRole('button', { name: 'Submit for review' }).click()
  await expect(page.getByText('Sent for review. Your live page stays as it is until we approve the changes.')).toBeVisible()
})

// Staying signed in across reloads is vendor-api's refresh cookie; demo mode keeps its data in page
// memory, so these journeys move with in-app links rather than reloads.
test('signing in lands on Home and signing out ends the session', async ({ page }, testInfo) => {
  await freezeTime(page)
  await page.goto('/login')
  await page.getByLabel('Work email').fill(DEMO.email)
  await page.getByLabel('Password', { exact: true }).fill(DEMO.password)
  await page.getByRole('button', { name: 'Sign in' }).click()
  const home = page.getByRole('heading', { level: 1, name: 'Home' })
  await expect(home).toBeVisible()
  if (testInfo.project.name === 'mobile') {
    await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Account' }).click()
  }
  await page.getByRole('button', { name: 'Sign out' }).click()
  await expect(page).toHaveURL(/\/login$/)
  await expect(page.getByRole('heading', { level: 1, name: 'Sign in to your seller account' })).toBeVisible()
  // Signing in and out replace the history entry, so Back never shows the signed-in pages again.
  await page.goBack()
  await expect(home).toHaveCount(0)
})

test('a signed-out deep link returns to its page after signing in', async ({ page }) => {
  await freezeTime(page)
  await page.goto('/store/details')
  await expect(page).toHaveURL(/\/login\?next=%2Fstore%2Fdetails$/)
  await page.getByLabel('Work email').fill(DEMO.email)
  await page.getByLabel('Password', { exact: true }).fill(DEMO.password)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Store details' })).toBeVisible()
})

test('a seller confirms and ships an order from a phone', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'mobile', 'The phone path; both widths are checked screen by screen')
  await signIn(page)
  await page.getByRole('region', { name: '3 new orders to confirm' }).getByRole('link', { name: 'See new orders' }).click()
  await page.getByRole('link', { name: /Order SZ-10231/ }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Order SZ-10231' })).toBeVisible()
  await expect(page.getByRole('link', { name: /^Call / })).toHaveCount(0)

  await page.getByRole('button', { name: 'Confirm order' }).click()
  await expect(page.getByText('Order confirmed.')).toBeVisible()
  await expect(page.getByRole('link', { name: /^Call / })).toBeVisible()

  await page.getByRole('button', { name: 'Mark as shipped' }).click()
  const sheet = page.getByRole('dialog', { name: 'Mark as shipped' })
  await sheet.getByRole('textbox', { name: 'Courier' }).fill('Delhivery')
  await sheet.getByRole('button', { name: 'Mark as shipped' }).click()
  await expect(page.getByText('Marked as shipped.')).toBeVisible()
  await expect(sheet).toHaveCount(0)

  await page.getByRole('link', { name: 'Back to Orders' }).click()
  await page.getByRole('tab', { name: 'Shipped' }).click()
  await expect(page.getByRole('link', { name: /Order SZ-10231/ })).toBeVisible()
})

test('phones move between the tabs and back from inner pages', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'mobile', 'Phone navigation only')
  await signIn(page)
  const tabs = page.getByRole('navigation', { name: 'Main' })
  await tabs.getByRole('link', { name: 'Products' }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Products' })).toBeVisible()
  await tabs.getByRole('link', { name: 'Home' }).click()
  await page.getByRole('link', { name: 'See all review decisions' }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Review status' })).toBeVisible()
  await tabs.getByRole('link', { name: 'Store' }).click()
  await page.getByRole('navigation', { name: 'Store pages' }).getByRole('link', { name: /^Brand page/ }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Brand page' })).toBeVisible()
  await page.getByRole('link', { name: 'Back to Store' }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Store' })).toBeVisible()
})
