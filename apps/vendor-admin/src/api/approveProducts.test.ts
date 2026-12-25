import { ADMIN_IDS, mockModuleToken, PRODUCT_IDS, productReviewId, brandReviewId, VENDOR_IDS } from '@shazlo/mock-vendor-api'
import { beforeEach, describe, expect, it } from 'vitest'
import { VENDOR_API_URL } from '../test/render'
import { resetMockDb } from '../test/server'

// The mock's POST /v1/admin/reviews/bulk-approve keeps vendor-api's rules
// (services/vendor-api/tests/test_admin_bulk_approve_api.py).

let db = resetMockDb()
beforeEach(() => {
  db = resetMockDb()
})

const token = () => mockModuleToken({ id: ADMIN_IDS.priya, name: 'Priya Mehta' }, Math.floor(Date.now() / 1000) + 300)

type Result = { review_id: string; outcome: string; code: string | null; message: string | null; at: string | null }

async function call(path: string, body?: unknown, { auth = true } = {}) {
  const response = await fetch(`${VENDOR_API_URL}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: `Bearer ${token()}` } : {}) },
    body: body === undefined || typeof body === 'string' ? body : JSON.stringify(body),
  })
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { status: response.status, body: (await response.json()) as any }
}
const approve = (body: unknown, options?: { auth: boolean }) => call('/v1/admin/reviews/bulk-approve', body, options)

const product = (id: string) => db.products.find((p) => p.id === id)!
const seen = (id: string) => ({ review_id: productReviewId(id), version: product(id).resubmission + 1 })
const waiting = () => db.products.filter((p) => p.status === 'pending_review').map((p) => p.id)
const outcomes = (results: Result[]) => results.map((r) => [r.outcome, r.code])

describe('mock vendor-api: approve several reviews', () => {
  it('approves each listed review as approving it alone would, in the order sent', async () => {
    const decisions = db.decisions.length
    const events = db.outbox.length
    const { status, body } = await approve({ reviews: [seen(PRODUCT_IDS.handloom), seen(PRODUCT_IDS.ajrakh)] })
    expect(status).toBe(200)
    expect(body.results).toEqual([PRODUCT_IDS.handloom, PRODUCT_IDS.ajrakh].map((id) => ({ review_id: productReviewId(id), outcome: 'approved', code: null, message: null, at: expect.any(String) })))
    for (const id of [PRODUCT_IDS.ajrakh, PRODUCT_IDS.handloom]) {
      expect(product(id).status).toBe('approved')
      expect(product(id).history[0]).toMatchObject({ event: 'approved', by: 'Priya Mehta' })
    }
    expect(db.decisions).toHaveLength(decisions + 2)
    expect(db.outbox).toHaveLength(events + 2)
  })

  it('gives the review and version each waiting product is approved by', async () => {
    const { body } = await call(`/v1/admin/vendors/${VENDOR_IDS.kalki}/products`)
    const ajrakh = body.items.find((p: { id: string }) => p.id === PRODUCT_IDS.ajrakh)
    expect([ajrakh.review_id, ajrakh.version]).toEqual([productReviewId(PRODUCT_IDS.ajrakh), 2])
  })

  // By the review page's rule: front, back, detail and worn photos, and 5 try-on photos.
  it('counts the required photos each product lacks in the vendor products list', async () => {
    const photosMissing = async (vendorId: string, id: string) => (await call(`/v1/admin/vendors/${vendorId}/products`)).body.items.find((p: { id: string }) => p.id === id).photos_missing as number
    expect(await photosMissing(VENDOR_IDS.kalki, PRODUCT_IDS.ajrakh)).toBe(0)
    expect(await photosMissing(VENDOR_IDS.indigo, PRODUCT_IDS.dabuSet)).toBe(3)
    product(PRODUCT_IDS.dabuSet).submitted.photos = product(PRODUCT_IDS.dabuSet).submitted.photos.filter((p) => p.slot !== 'back')
    expect(await photosMissing(VENDOR_IDS.indigo, PRODUCT_IDS.dabuSet)).toBe(4)
  })

  it('reports each failure and approves the rest', async () => {
    product(PRODUCT_IDS.dabuSkirt).status = 'rejected'
    const { body } = await approve({
      reviews: [seen(PRODUCT_IDS.ajrakh), seen(PRODUCT_IDS.dabuSkirt), { ...seen(PRODUCT_IDS.handloom), version: 99 }, { review_id: productReviewId('00000000-0000-4000-8000-000000000000'), version: 1 }, { review_id: brandReviewId(VENDOR_IDS.nila), version: 2 }],
    })
    expect(outcomes(body.results)).toEqual([['approved', null], ['failed', 'review_already_decided'], ['failed', 'stale_review'], ['failed', 'review_not_found'], ['failed', 'not_a_product_review']])
    expect(product(PRODUCT_IDS.handloom).status).toBe('pending_review')
  })

  it.each([['suspended', 'This vendor is suspended. Reactivate it before approving.'], ['rejected', 'This vendor was rejected. Reactivate it before approving.']] as const)('approves nothing of a %s vendor, together or alone', async (state, message) => {
    db.vendors.find((v) => v.id === VENDOR_IDS.kalki)!.status = state
    const { status, body } = await approve({ reviews: [seen(PRODUCT_IDS.ajrakh), seen(PRODUCT_IDS.phulkari)] })
    expect(status).toBe(200)
    expect(body.results[0]).toMatchObject({ outcome: 'failed', code: 'vendor_not_active', message })
    expect(body.results[1]).toMatchObject({ outcome: 'approved' })
    const alone = await call(`/v1/admin/reviews/${productReviewId(PRODUCT_IDS.ajrakh)}/approve`, { version: 2 })
    expect([alone.status, alone.body.error.code, alone.body.error.message]).toEqual([409, 'vendor_not_active', message])
    expect(product(PRODUCT_IDS.ajrakh).status).toBe('pending_review')
  })

  const some = (n: number) => Array.from({ length: n }, (_, i) => ({ review_id: `7e710000-0000-4000-8000-${String(i + 500).padStart(12, '0')}`, version: 1 }))
  it('takes 100 reviews', async () => {
    const { status, body } = await approve({ reviews: some(100) })
    expect([status, body.results.length]).toEqual([200, 100])
  })

  it.each<[string, () => unknown]>([
    ['an empty list', () => ({ reviews: [] })],
    ['no list', () => ({})],
    ['a body that is not JSON', () => 'not json'],
    ['101 reviews', () => ({ reviews: some(101) })],
    ['a review twice', () => ({ reviews: [seen(PRODUCT_IDS.ajrakh), seen(PRODUCT_IDS.dabuSkirt), seen(PRODUCT_IDS.ajrakh)] })],
    ['a review without the version seen', () => ({ reviews: [{ review_id: productReviewId(PRODUCT_IDS.ajrakh) }] })],
    ['an id that is not a UUID', () => ({ reviews: [{ review_id: 'rev_1', version: 1 }] })],
  ])('answers 422 for %s and approves nothing', async (_, body) => {
    const before = waiting()
    const { status, body: answer } = await approve(body())
    expect(status).toBe(422)
    expect(answer.error).toMatchObject({ code: 'validation_error', details: [{ loc: ['body', 'reviews'], msg: expect.any(String) }] })
    expect(waiting()).toEqual(before)
  })

  it('answers 401 without the module token', async () => {
    const { status } = await approve({ reviews: [seen(PRODUCT_IDS.ajrakh)] }, { auth: false })
    expect(status).toBe(401)
    expect(product(PRODUCT_IDS.ajrakh).status).toBe('pending_review')
  })
})
