import { expect, test } from '@playwright/test'
import { approveReview, approveVendor } from './support/admin'
import { E2E, PASSWORD, uniqueEmail } from './support/env'
import { emailTo, linkIn } from './support/mail'
import { fakeImageHost, file } from './support/photos'

test('@phone a new brand signs up, confirms the email, fills the brand page and is approved', async ({ page, request }, testInfo) => {
  test.slow()
  const phone = testInfo.project.name === 'mobile'
  const email = uniqueEmail('journey')
  const brand = `Journey ${email.split('@')[0]!.slice(8)}`.slice(0, 40)
  const step = (title: string) => expect(page.getByRole('heading', { level: 1, name: title })).toBeVisible()
  const next = () => page.getByRole('button', { name: 'Continue' }).click()

  await page.goto('/signup')
  await page.getByRole('button', { name: 'Start' }).click()
  await step('Your brand')
  await page.getByRole('textbox', { name: 'Store name' }).fill(brand)
  await page.getByRole('group', { name: 'Who do you sell for?' }).getByRole('radio', { name: 'Both' }).check()
  await page.getByRole('textbox', { name: 'City or area you ship from' }).fill('Jaipur')
  await next()
  await step('Contact')
  await page.getByRole('textbox', { name: 'Your name' }).fill('Meera Joshi')
  await page.getByRole('textbox', { name: 'Mobile number' }).fill('98290 12345')
  await page.getByRole('textbox', { name: 'Email' }).fill(email)
  await page.getByLabel('Choose a password', { exact: true }).fill(PASSWORD)
  await next()
  await step('Delivery')
  await page.getByRole('radio', { name: /^Shazlo delivery service/ }).check()
  await page.getByRole('textbox', { name: 'House or shop number, building and street' }).fill('14 Bagru Road')
  await page.getByRole('textbox', { name: 'Area' }).fill('Sanganer')
  await page.getByRole('textbox', { name: 'City', exact: true }).fill('Jaipur')
  await page.getByRole('textbox', { name: 'PIN code' }).fill('302029')
  await next()
  await step('Returns')
  await page.getByRole('radio', { name: 'No returns' }).check()
  await next()
  await step('Payment on delivery')
  await page.getByRole('checkbox', { name: 'UPI on delivery' }).check()
  await next()
  await step('Payouts')
  await page.getByRole('radio', { name: 'UPI ID' }).check()
  await page.getByRole('textbox', { name: 'UPI ID' }).fill('meera@okhdfcbank')
  await next()
  await step('Business details and commission')
  await page.getByRole('textbox', { name: 'Legal business name' }).fill('Meera Joshi')
  await page.getByRole('group', { name: 'Is your business registered for GST?' }).getByRole('radio', { name: /^No, not registered/ }).check()
  await page.getByRole('radio', { name: 'Propose a rate' }).check()
  await page.getByRole('textbox', { name: 'Rate you propose, in %' }).fill('12')
  await page.getByRole('checkbox', { name: /I agree to the/ }).check()
  await page.getByRole('checkbox', { name: /never be higher than my price anywhere else/ }).check()
  await next()
  await step('Check your answers')
  // The first try does not get through: the page says so where the seller is looking, and keeps the answers.
  const signup = `${E2E.vendorApiUrl}/v1/auth/signup`
  await page.route(signup, (route) => route.abort('connectionrefused'))
  await page.getByRole('button', { name: 'Send application' }).click()
  await expect(page.getByRole('alert').filter({ hasText: 'Could not reach the server' })).toBeInViewport({ ratio: 1 })
  await page.unroute(signup)
  await page.getByRole('button', { name: 'Send application' }).click()
  await expect(page.getByRole('heading', { name: 'Application received' })).toBeVisible()

  await page.goto(linkIn(await emailTo(request, email, /verify your email/i), '/verify-email'))
  await expect(page.getByRole('heading', { level: 1, name: /confirmed/i })).toBeVisible()
  // The token is out of the address bar as soon as the page has read it.
  expect(new URL(page.url()).hash).toBe('')

  await page.goto('/login')
  await page.getByLabel('Work email').fill(email)
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD)
  const me = page.waitForResponse((r) => r.url().endsWith('/v1/vendor/me') && r.ok())
  await page.getByRole('button', { name: 'Sign in' }).click()
  const vendorId = ((await (await me).json()) as { vendor: { id: string } }).vendor.id
  await expect(page.getByRole('heading', { level: 1, name: phone ? 'Home' : 'Overview' })).toBeVisible()

  await fakeImageHost(page, email)
  await page.goto('/brand')
  await page.getByLabel('Logo file').setInputFiles(file('logo.png'))
  await expect(page.getByAltText('Logo preview')).toBeVisible()
  await page.getByLabel('Cover image file').setInputFiles(file('cover.png'))
  await expect(page.getByAltText('Cover image preview')).toBeVisible()
  await page.getByRole('textbox', { name: /^Story/ }).fill('We dye every metre by hand in Sanganer.')
  await page.getByRole('button', { name: 'Submit for review' }).click()
  await expect(page.getByText('Sent for review. Your brand page goes live once we approve it.')).toBeInViewport()

  await approveVendor(request, vendorId)
  await emailTo(request, email, /account is approved/i)
  await approveReview(request, vendorId, 'brand_profile')

  await page.reload()
  await expect(page.getByRole('textbox', { name: /^Story/ })).toHaveValue('We dye every metre by hand in Sanganer.')
  await expect(page.getByText('Live', { exact: true }).first()).toBeVisible()
})
