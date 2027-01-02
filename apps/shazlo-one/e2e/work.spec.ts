import { expect, test } from '@playwright/test'
import { E2E } from './support/env'
import { moduleIframe, SIGN_IN_HEADING } from './support/shell'
import { expectAccessible, goToQueue, openFromQueue, openModule, seedWork, signInReviewer, tickChecklist } from './support/work'

// The admin's real work, through the shell and its frame, against the real services. Every result is
// read back from vendor-admin-api (or after a reload), not only from the message on the screen.

interface Review {
  status: string
  rejection_reason?: string | null
}
interface Commission {
  state: string
  agreed_bps: number | null
}

test.describe('the admin’s work in Vendors', () => {
  test('open each kind of item from the queue by clicking it', async ({ page, request }) => {
    const work = seedWork()
    await signInReviewer(page, request, 'from-queue')

    let frame = await goToQueue(page)
    await openFromQueue(page, work.vendor.name, 2, `/review/product/${work.product_review_id}`)
    await expect(frame.getByRole('heading', { level: 1 })).toContainText(work.product_title)
    await expect(frame.getByRole('button', { name: 'Approve and publish' })).toBeVisible()

    // Back is the queue again, and the next item opens from it.
    await page.goBack()
    await expect(frame.getByRole('heading', { level: 1, name: 'Review queue' })).toBeVisible()
    await openFromQueue(page, work.vendor.name, 2, `/review/brand/${work.brand_review_id}`)
    await expect(frame.getByRole('heading', { level: 1 })).toContainText(work.vendor.name)

    frame = await goToQueue(page)
    await openFromQueue(page, work.pending_vendor.name, 2, `/vendors/${work.pending_vendor.id}`)
    await expect(frame.getByRole('heading', { level: 1 })).toContainText(work.pending_vendor.name)
    await expect(frame.getByRole('button', { name: 'Approve vendor' })).toBeVisible()
  })

  test('approve a product', async ({ page, request }, testInfo) => {
    const work = seedWork()
    const reviewer = await signInReviewer(page, request, 'approve-product')
    const frame = await openModule(page, `/review/product/${work.product_review_id}`)
    await expect(frame.getByRole('heading', { level: 1 })).toContainText(work.product_title)
    await expectAccessible(page, testInfo, 'Product review')

    await tickChecklist(page)
    await frame.getByRole('button', { name: 'Approve and publish' }).click()
    await expect(page.getByRole('status').filter({ hasText: `Approved ${work.product_title}` })).toBeVisible()

    expect((await reviewer.read<Review>(`/reviews/${work.product_review_id}`)).status).toBe('approved')
    await page.reload()
    await expect(frame.getByText(/Approved by/).first()).toBeVisible()
    await expect(frame.getByRole('button', { name: 'Approve and publish' })).toHaveCount(0)
  })

  test('send back a brand page with a reason', async ({ page, request }, testInfo) => {
    const work = seedWork()
    const reviewer = await signInReviewer(page, request, 'send-back')
    const frame = await openModule(page, `/review/brand/${work.brand_review_id}`)
    await expectAccessible(page, testInfo, 'Brand page review')

    const message = 'Please replace the cover image: its text is baked in.'
    await frame.getByRole('button', { name: 'Send back', exact: true }).click()
    const dialog = frame.getByRole('dialog')
    await dialog.getByRole('radio').first().check()
    await dialog.getByLabel('Message to the seller').fill(message)
    await expectAccessible(page, testInfo, 'Send back dialog')
    await dialog.getByRole('button', { name: 'Send back to seller' }).click()
    await expect(dialog).toBeHidden()

    const review = await reviewer.read<Review>(`/reviews/${work.brand_review_id}`)
    expect(review.status).toBe('rejected')
    expect(JSON.stringify(review)).toContain(message)
    await page.reload()
    await expect(frame.getByText(/Sent back by/).first()).toBeVisible()
  })

  test('approve a vendor application', async ({ page, request }, testInfo) => {
    const work = seedWork()
    const reviewer = await signInReviewer(page, request, 'approve-vendor')
    const id = work.pending_vendor.id
    const frame = await openModule(page, `/vendors/${id}`)
    await expect(frame.getByRole('heading', { level: 1 })).toContainText(work.pending_vendor.name)
    await expectAccessible(page, testInfo, 'Vendor application')

    await frame.getByRole('textbox', { name: /^Commission/ }).fill('14')
    await frame.getByRole('checkbox', { name: 'Vendor agreement signed (offline)' }).check()
    await expect(frame.getByRole('button', { name: 'Approve vendor' })).toBeDisabled()
    await frame.getByRole('checkbox', { name: 'I checked that the Instagram or website shows their own work' }).check()
    await frame.getByRole('button', { name: 'Approve vendor' }).click()
    await expect(page.getByRole('status').filter({ hasText: `Approved ${work.pending_vendor.name}` })).toBeVisible()

    expect((await reviewer.read<{ status: string }>(`/vendors/${id}`)).status).toBe('approved')
    expect(await reviewer.read<Commission>(`/vendors/${id}/commission`)).toMatchObject({ state: 'agreed', agreed_bps: 1400 })
    await page.reload()
    await expect(frame.getByRole('button', { name: 'Approve vendor' })).toHaveCount(0)
  })

  test('approve a brand’s proposed commission, and set one for a brand with none', async ({ page, request }, testInfo) => {
    const work = seedWork()
    const reviewer = await signInReviewer(page, request, 'commission')
    const frame = await openModule(page, `/vendors/${work.vendor.id}`)
    await expectAccessible(page, testInfo, 'Commission proposal')
    await frame.getByRole('button', { name: 'Approve 15%' }).click()
    await expect(page.getByRole('status').filter({ hasText: `Agreed 15% with ${work.vendor.name}` })).toBeVisible()
    expect(await reviewer.read<Commission>(`/vendors/${work.vendor.id}/commission`)).toMatchObject({ state: 'agreed', agreed_bps: 1500 })

    await openModule(page, `/vendors/${work.unset_vendor.id}`)
    await frame.getByRole('button', { name: 'Set rate' }).click()
    const dialog = frame.getByRole('dialog')
    await dialog.getByRole('textbox', { name: /^Commission/ }).fill('12.5')
    await expectAccessible(page, testInfo, 'Set rate dialog')
    await dialog.getByRole('button', { name: 'Save rate' }).click()
    await expect(dialog).toBeHidden()
    expect(await reviewer.read<Commission>(`/vendors/${work.unset_vendor.id}/commission`)).toMatchObject({ state: 'agreed', agreed_bps: 1250 })
    await page.reload()
    await expect(frame.getByText('12.5%').first()).toBeVisible()
  })

  test('retry a failed event', async ({ page, request }, testInfo) => {
    const work = seedWork()
    const reviewer = await signInReviewer(page, request, 'retry')
    const frame = await openModule(page, `/publishing?status=failed&event=${work.failed_event_id}`)
    const retry = frame.getByRole('button', { name: 'Retry now' }).last()
    await expect(retry).toBeVisible()
    await expectAccessible(page, testInfo, 'Failed event')
    await retry.click()
    await expect(page.getByRole('status').filter({ hasText: /queue|sent again|Retried/i }).first()).toBeVisible()
    await expect.poll(async () => (await reviewer.read<{ status: string }>(`/outbox/${work.failed_event_id}`)).status).toBe('pending')
  })

  test('the Orders page opens for a reviewer, and a mistyped order says it is not there', async ({ page, request }, testInfo) => {
    await signInReviewer(page, request, 'orders')
    const frame = await openModule(page, '/orders?status=all')
    await expect(frame.getByRole('heading', { level: 1, name: 'Orders' })).toBeVisible()
    // The stack has no Core, so there may be no orders: the list or its empty state, never an error.
    await expect(frame.getByRole('table', { name: 'Orders' }).or(frame.getByRole('list', { name: 'Orders' })).or(frame.getByRole('heading', { name: 'No orders yet' }))).toBeVisible()
    await expectAccessible(page, testInfo, 'Orders')
    await openModule(page, '/orders/0a0d0000-0000-4000-8000-00000000ffff')
    await expect(frame.getByRole('heading', { level: 1, name: 'We could not find that order' })).toBeVisible()
  })

  test('sign out', async ({ page, request }) => {
    const work = seedWork()
    await signInReviewer(page, request, 'sign-out')
    await openModule(page, `/review/product/${work.product_review_id}`)
    // Below 900 px the sidebar, and its Sign out, is a drawer.
    if ((page.viewportSize()?.width ?? 0) < 900) await page.getByRole('button', { name: 'Menu' }).click()
    await page.getByRole('button', { name: 'Sign out', exact: true }).click()
    await expect(page.getByRole('heading', { level: 1, name: SIGN_IN_HEADING })).toBeVisible()
    await expect(moduleIframe(page)).toHaveCount(0)
    await page.goto(`${E2E.shellUrl}/vendors/queue`)
    await expect(page.getByRole('heading', { level: 1, name: SIGN_IN_HEADING })).toBeVisible()
  })
})
