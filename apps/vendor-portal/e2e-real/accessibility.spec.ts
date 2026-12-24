import AxeBuilder from '@axe-core/playwright'
import { expect, test, type Page } from '@playwright/test'
import { settle } from '../e2e/support'
import { makeSeller, signIn } from './support/seller'

/** Fails on serious or critical WCAG A/AA problems, naming the screen, the element and why. */
async function expectAccessible(page: Page, path: string) {
  const results = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()
  const blocking = results.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical')
  expect.soft(blocking.flatMap((v) => v.nodes.map((n) => `${path} ${v.id} ${n.target.join(' ')}: ${n.failureSummary} ${n.html.slice(0, 160)}`))).toEqual([])
}

test('signed-out screens have no serious accessibility problems', async ({ page }) => {
  for (const path of ['/login', '/signup']) {
    await page.goto(path)
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
    await settle(page)
    await expectAccessible(page, path)
  }
})

test('signed-in screens have no serious accessibility problems', async ({ page, request }) => {
  test.slow()
  const seller = await makeSeller(request, 'axe')
  await signIn(page, seller.email)
  for (const path of ['/', '/brand', '/products/new', '/products/import']) {
    await page.goto(path)
    await expect(page.getByRole('heading', { level: 1 }).or(page.getByRole('dialog')).first()).toBeVisible()
    await settle(page)
    await expectAccessible(page, path)
  }
})
