import { expect, test } from '@playwright/test'
import { E2E } from './support/env'
import { deactivateAdmin } from './support/identity'
import { moduleFrame, SIGN_IN_HEADING } from './support/shell'
import { openModule, seedWork, signInReviewer, tickChecklist } from './support/work'

// Trying to break the admin's work. Expired tokens refreshed in the background, sign-out across two
// tabs and framing are in session.spec.ts and security.spec.ts. A service that is "down" here is one
// the browser cannot reach (the request is aborted): the tests do not stop the stack's containers.

const approve = { name: 'Approve and publish' } as const
// The button changes its name while an approval is out, so its absence does not mean the answer is in.
const APPROVED = 'Approved. Publishing to the app.'

test.describe('breaking the admin’s work', () => {
  test('vendor-admin-api down: the module says so, the session stays, and a retry recovers', async ({ page, request }) => {
    const work = seedWork()
    await signInReviewer(page, request, 'api-down')
    await page.route(`${E2E.vendorAdminApiUrl}/**`, (route) => route.abort('connectionrefused'))
    await page.goto(`/vendors/review/product/${work.product_review_id}`)
    const frame = moduleFrame(page)
    await expect(frame.getByText('We could not load this submission')).toBeVisible({ timeout: 30_000 })
    await expect(page).not.toHaveURL(/sign-in/)
    await page.unroute(`${E2E.vendorAdminApiUrl}/**`)
    await frame.getByRole('button', { name: 'Try again' }).click()
    await expect(frame.getByRole('button', approve)).toBeVisible()
  })

  test('vendor-admin-api down when a phone approves: the message is on the screen, the checks stay, and approving again works once', async ({ page, request }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    const work = seedWork()
    const reviewer = await signInReviewer(page, request, 'phone-down')
    const frame = await openModule(page, `/review/product/${work.product_review_id}`)
    await tickChecklist(page)
    await page.route(`${E2E.vendorAdminApiUrl}/**`, (route) => route.abort('connectionrefused'))
    await frame.getByRole('button', approve).click()
    // The page is long: the button is at its end and the message at its start.
    await expect(frame.getByRole('alert')).toBeInViewport({ ratio: 1 })
    await page.unroute(`${E2E.vendorAdminApiUrl}/**`)
    for (const box of await frame.getByRole('group', { name: 'Review checklist' }).getByRole('checkbox').all()) await expect(box).toBeChecked()
    await frame.getByRole('button', approve).click()
    await expect(frame.getByText(APPROVED)).toBeVisible()
    expect((await reviewer.read<{ status: string }>(`/reviews/${work.product_review_id}`)).status).toBe('approved')
  })

  test('a slow connection and a double click: one approval is sent', async ({ page, request }) => {
    const work = seedWork()
    const reviewer = await signInReviewer(page, request, 'slow')
    const frame = await openModule(page, `/review/product/${work.product_review_id}`)
    await tickChecklist(page)
    let sent = 0
    let release = () => {}
    const held = new Promise<void>((resolve) => (release = resolve))
    await page.route(`${E2E.vendorAdminApiUrl}/v1/admin/reviews/${work.product_review_id}/approve`, async (route) => {
      if (route.request().method() === 'POST') sent += 1
      await held
      await route.continue()
    })
    await frame.getByRole('button', approve).dblclick()
    await expect.poll(() => sent).toBe(1)
    // Still out: nothing on the page can decide it a second time.
    await expect(frame.getByRole('button', { name: 'Send back', exact: true })).toBeDisabled()
    release()
    await expect(frame.getByText(APPROVED)).toBeVisible()
    expect(sent).toBe(1)
    expect((await reviewer.read<{ status: string }>(`/reviews/${work.product_review_id}`)).status).toBe('approved')
  })

  test('identity-api down: a reviewer’s open page can still finish its decision, and signs nobody out', async ({ page, request }) => {
    const work = seedWork()
    const reviewer = await signInReviewer(page, request, 'identity-down')
    const frame = await openModule(page, `/review/product/${work.product_review_id}`)
    await tickChecklist(page)
    await page.route(`${E2E.shellUrl}/v1/auth/**`, (route) => route.abort('connectionrefused'))
    await frame.getByRole('button', approve).click()
    await expect.poll(async () => (await reviewer.read<{ status: string }>(`/reviews/${work.product_review_id}`)).status).toBe('approved')
    await expect(page).not.toHaveURL(/sign-in/)
  })

  test('a token vendor-admin-api refuses in the middle of an approval is replaced, and the item is approved once', async ({ page, request }) => {
    const work = seedWork()
    const reviewer = await signInReviewer(page, request, 'expired')
    const frame = await openModule(page, `/review/product/${work.product_review_id}`)
    await tickChecklist(page)
    const answers: number[] = []
    const approval = `${E2E.vendorAdminApiUrl}/v1/admin/reviews/${work.product_review_id}/approve`
    page.on('response', (r) => {
      if (r.url() === approval && r.request().method() === 'POST') answers.push(r.status())
    })
    let spoiled = false
    await page.route(approval, async (route) => {
      if (route.request().method() !== 'POST' || spoiled) return route.continue()
      spoiled = true
      // The real server's real refusal: the request goes out with a token it cannot accept.
      await route.continue({ headers: { ...route.request().headers(), authorization: 'Bearer expired' } })
    })
    await frame.getByRole('button', approve).click()
    await expect.poll(() => answers).toEqual([401, 200])
    expect((await reviewer.read<{ status: string }>(`/reviews/${work.product_review_id}`)).status).toBe('approved')
  })

  // Only two roles exist and identity-api refuses an admin with none, so a reviewer is removed by
  // deactivation. vendor-admin-api trusts the signed token it already has until that expires (minutes);
  // what is checked is that the shell cannot renew it.
  test('a reviewer removed between two refreshes: the next load is signed out, with no module', async ({ page, request }) => {
    const work = seedWork()
    const reviewer = await signInReviewer(page, request, 'removed')
    const frame = await openModule(page, `/review/product/${work.product_review_id}`)
    await expect(frame.getByRole('button', approve)).toBeVisible()
    await deactivateAdmin(request, reviewer.admin)
    await page.reload()
    await expect(page.getByRole('heading', { level: 1, name: SIGN_IN_HEADING })).toBeVisible()
    await expect(page.locator('iframe')).toHaveCount(0)
  })

  test('two reviewers decide the same item: the second is told who did, and changes nothing', async ({ page, request, browser }) => {
    // Two admins sign in and choose a password: twice the work of the other tests.
    test.slow()
    const work = seedWork()
    await signInReviewer(page, request, 'first')
    const other = await browser.newContext()
    const secondPage = await other.newPage()
    await signInReviewer(secondPage, request, 'second')
    const a = await openModule(page, `/review/product/${work.product_review_id}`)
    const b = await openModule(secondPage, `/review/product/${work.product_review_id}`)
    await tickChecklist(page)
    await tickChecklist(secondPage)
    await a.getByRole('button', approve).click()
    await expect(a.getByText(APPROVED)).toBeVisible()
    await b.getByRole('button', approve).click()
    // It does not yet name the other reviewer (vendor-api stores only their id).
    await expect(b.getByText(/^Already approved by /)).toBeVisible()
    await expect(b.getByText('Someone else decided this while you were reviewing.')).toBeVisible()
    await expect(b.getByRole('button', approve)).toHaveCount(0)
    await other.close()
  })

  test('the module opened outside the shell shows nothing and calls no API', async ({ page }) => {
    const work = seedWork()
    const calls: string[] = []
    page.on('request', (r) => {
      if (r.url().startsWith(E2E.vendorAdminApiUrl)) calls.push(r.url())
    })
    await page.goto(`${E2E.moduleUrl}/review/product/${work.product_review_id}`)
    await expect(page.getByRole('heading', { name: 'Open this in Shazlo One' })).toBeVisible()
    await expect(page.getByRole('heading', { name: SIGN_IN_HEADING })).toHaveCount(0)
    await page.waitForLoadState('networkidle')
    expect(calls).toEqual([])
  })
})
