import { describe, expect, it, vi } from 'vitest'
import { ApiError } from '../http'
import { approveInBatches, BULK_BATCH } from './approvals'

type Sent = { review_id: string; version: number }[]

const products = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `p${i}`, review_id: `r${i}`, version: 1 }))
const approvedAll = (reviews: Sent) => ({ results: reviews.map((r) => ({ review_id: r.review_id, outcome: 'approved' as const, code: null, message: null, at: '2026-12-24T10:00:00Z' })) })
const offline = () => new ApiError(0, 'network_error', 'We could not reach Shazlo. Check your connection, or try again in a minute.')

describe('approveInBatches', () => {
  it('sends the review ids and versions, never the product ids, at most 100 at a time, one after another', async () => {
    const sent: Sent[] = []
    let running = 0
    let most = 0
    const result = await approveInBatches(products(250), async (reviews) => {
      most = Math.max(most, (running += 1))
      sent.push(reviews)
      await Promise.resolve()
      running -= 1
      return approvedAll(reviews)
    })
    expect(BULK_BATCH).toBe(100)
    expect(sent.map((batch) => batch.length)).toEqual([100, 100, 50])
    expect(most).toBe(1)
    expect(sent[0]![0]).toEqual({ review_id: 'r0', version: 1 })
    expect(new Set(sent.flat().map((r) => r.review_id)).size).toBe(250)
    expect(result.approved.map((a) => a.id)).toEqual(products(250).map((p) => p.id))
    expect(result.failed).toEqual([])
  })

  it('names each failure by product, in the dialog’s words where it has them', async () => {
    const codes = ['review_already_decided', 'stale_review', 'review_not_found', 'vendor_not_active', 'constructor']
    const result = await approveInBatches(products(5), async (reviews) => ({
      results: reviews.map((r, i) => ({ review_id: r.review_id, outcome: 'failed' as const, code: codes[i]!, message: `server says ${i}`, at: null })),
    }))
    expect(result.approved).toEqual([])
    expect(result.failed.map((f) => [f.id, f.code, f.message])).toEqual([
      ['p0', 'not_pending', 'server says 0'],
      ['p1', 'changed', 'server says 1'],
      ['p2', 'not_found', 'server says 2'],
      ['p3', 'other', 'server says 3'],
      ['p4', 'other', 'server says 4'],
    ])
  })

  it('throws when the first request fails, so the dialog stays with the reason', async () => {
    const send = vi.fn(async () => {
      throw offline()
    })
    await expect(approveInBatches(products(150), send)).rejects.toMatchObject({ code: 'network_error' })
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('keeps what was approved when a later request gets no answer, and sends nothing more', async () => {
    const send = vi.fn(async (reviews: Sent) => {
      if (send.mock.calls.length === 2) throw offline()
      return approvedAll(reviews)
    })
    const result = await approveInBatches(products(250), send)
    expect(send).toHaveBeenCalledTimes(2)
    expect(result.approved).toHaveLength(100)
    expect(result.failed.map((f) => f.code)).toEqual([...Array(100).fill('unconfirmed'), ...Array(50).fill('not_sent')])
    // Every product is accounted for exactly once.
    expect([...result.approved, ...result.failed].map((x) => x.id)).toEqual(products(250).map((p) => p.id))
  })

  it.each([401, 403, 422, 429])('knows a %i refused the whole request: nothing in it was approved', async (status) => {
    const send = vi.fn(async (reviews: Sent) => {
      if (send.mock.calls.length === 2) throw new ApiError(status, 'refused', 'Refused.')
      return approvedAll(reviews)
    })
    const result = await approveInBatches(products(150), send)
    expect(result.failed.map((f) => f.code)).toEqual(Array(50).fill('not_sent'))
  })

  it('cannot say after a server error', async () => {
    const send = vi.fn(async (reviews: Sent) => {
      if (send.mock.calls.length === 2) throw new ApiError(502, 'http_502', 'Bad gateway')
      return approvedAll(reviews)
    })
    expect((await approveInBatches(products(101), send)).failed.map((f) => f.code)).toEqual(['unconfirmed'])
  })

  it('does not count as approved what the answer leaves out', async () => {
    const result = await approveInBatches(products(2), async (reviews) => ({ results: approvedAll(reviews).results.slice(0, 1) }))
    expect(result.approved.map((a) => a.id)).toEqual(['p0'])
    expect(result.failed.map((f) => [f.id, f.code])).toEqual([['p1', 'unconfirmed']])
  })
})
