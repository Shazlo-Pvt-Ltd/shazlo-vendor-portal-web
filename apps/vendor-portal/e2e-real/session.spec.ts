import { expect, test } from '@playwright/test'
import { E2E } from './support/env'
import { makeSeller, signIn } from './support/seller'

const signInHeading = 'Sign in to your seller account'

test('a reload keeps the seller signed in, and signing out ends every tab', async ({ page, context, request }) => {
  test.slow()
  const seller = await makeSeller(request, 'session')
  await signIn(page, seller.email, '/products')
  await page.reload()
  await expect(page.getByRole('heading', { level: 1, name: 'Products' })).toBeVisible()

  const second = await context.newPage()
  await second.goto('/brand')
  await expect(second.getByRole('heading', { level: 1, name: 'Brand page' })).toBeVisible()

  await page.getByRole('button', { name: 'Sign out' }).click()
  await expect(page.getByRole('heading', { level: 1, name: signInHeading })).toBeVisible()
  await expect(second.getByRole('heading', { level: 1, name: signInHeading })).toBeVisible()
  // The refresh cookie is spent too: a reload does not bring the session back.
  await second.goto('/products')
  await expect(second).toHaveURL(/\/login\?next=%2Fproducts$/)
})

test('an expired access token is renewed without the seller noticing', async ({ page, request }) => {
  const seller = await makeSeller(request, 'renewal')
  await signIn(page, seller.email)

  // The next product request carries a token vendor-api refuses, as it would an expired one. The
  // 401, the refresh with the cookie and the retry are all real.
  let spoiled = false
  await page.route(`${E2E.vendorApiUrl}/v1/vendor/products**`, (route) => {
    if (spoiled || route.request().method() !== 'GET') return route.fallback()
    spoiled = true
    return route.continue({ headers: { ...route.request().headers(), authorization: 'Bearer expired' } })
  })
  const renewed = page.waitForResponse((r) => r.url().endsWith('/v1/auth/refresh') && r.ok())
  await page.getByRole('navigation', { name: 'Seller sections' }).getByRole('link', { name: /^Products/ }).click()
  await renewed
  await expect(page.getByRole('heading', { level: 1, name: 'Products' })).toBeVisible()
  await expect(page.getByRole('button', { name: /^Add (a |your first )?product/i }).or(page.getByRole('link', { name: /^Add (a |your first )?product/i })).first()).toBeVisible()
  expect(spoiled).toBe(true)
})
