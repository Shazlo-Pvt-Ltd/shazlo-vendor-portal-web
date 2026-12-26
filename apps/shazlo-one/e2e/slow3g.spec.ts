import { expect, test } from '@playwright/test'
import { SIGN_IN_HEADING } from './support/shell'
import { goToQueue, openFromQueue, seedWork, signInReviewer, tickChecklist } from './support/work'

// A reviewer's whole session on a slow 3G connection, against built apps (playwright.slow.config.ts).
// The network is Chromium's own throttle, over the shell and the module's frame: DevTools' "Slow 3G",
// 2 s before each answer and 50 kB/s each way. The module has 10 s to say it is ready (ADR 0001 §7),
// and this run has to make that without a Try again.
const SLOW_3G = { offline: false, latency: 2_000, downloadThroughput: 50_000, uploadThroughput: 50_000 }

test('a whole session on slow 3G: sign in, open an item from the queue, approve it, sign out', async ({ page, request }) => {
  const work = seedWork()
  const network = await page.context().newCDPSession(page)
  await network.send('Network.enable')
  await network.send('Network.emulateNetworkConditions', SLOW_3G)

  const started = Date.now()
  const reviewer = await signInReviewer(page, request, 'slow-3g')
  const frame = await goToQueue(page)
  await openFromQueue(page, work.vendor.name, 2, `/review/product/${work.product_review_id}`)
  await expect(frame.getByRole('heading', { level: 1 })).toContainText(work.product_title)
  await tickChecklist(page)
  await frame.getByRole('button', { name: 'Approve and publish' }).click()
  await expect(page.getByRole('status').filter({ hasText: `Approved ${work.product_title}` })).toBeVisible()
  expect((await reviewer.read<{ status: string }>(`/reviews/${work.product_review_id}`)).status).toBe('approved')

  await page.getByRole('button', { name: 'Sign out', exact: true }).click()
  await expect(page.getByRole('heading', { level: 1, name: SIGN_IN_HEADING })).toBeVisible()
  await expect(page.locator('iframe')).toHaveCount(0)
  // Proof the throttle was on: signing in alone is several round trips of 2 s each.
  expect(Date.now() - started).toBeGreaterThan(20_000)
})
