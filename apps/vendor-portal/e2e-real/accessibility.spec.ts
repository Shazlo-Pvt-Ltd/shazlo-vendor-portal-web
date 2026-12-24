import { expect, test } from '@playwright/test'
import { expectAccessible, settle } from '../e2e/support'
import { makeSeller, signIn } from './support/seller'

test('signed-out screens have no serious accessibility problems', async ({ page }, testInfo) => {
  for (const path of ['/login', '/signup']) {
    await page.goto(path)
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
    await settle(page)
    await expectAccessible(page, testInfo)
  }
})

test('signed-in screens have no serious accessibility problems', async ({ page, request }, testInfo) => {
  test.slow()
  const seller = await makeSeller(request, 'axe')
  await signIn(page, seller.email)
  for (const path of ['/', '/brand', '/products/new', '/products/import']) {
    await page.goto(path)
    await expect(page.getByRole('heading', { level: 1 }).or(page.getByRole('dialog')).first()).toBeVisible()
    await settle(page)
    await expectAccessible(page, testInfo)
  }
})
