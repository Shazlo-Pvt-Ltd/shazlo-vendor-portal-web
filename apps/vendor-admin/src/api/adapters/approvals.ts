import { ApiError } from '../http'
import type * as M from '../model'
import type { components } from '../schema'

// vendor-api's `POST /v1/admin/reviews/bulk-approve` takes reviews, and at most 100 of them; the screen
// approves products, any number of them. So the products go in requests of 100, one after another, and
// the answers are joined, by product.
type WireAnswer = components['schemas']['BulkApproveOut']
type Review = components['schemas']['BulkReviewItem']
type Failure = M.ApproveProductsResult['failed'][number]

export const BULK_BATCH = 100

// vendor-api's codes that the dialog has its own words for; any other is told in the server's.
const CODES: Record<string, Failure['code']> = { review_already_decided: 'not_pending', stale_review: 'changed', review_not_found: 'not_found' }

/**
 * A request that fails outright stops the run: nothing more is sent, so nothing is approved after the
 * reviewer is told. The first one failing throws (nothing is known to be approved, and the reason shows
 * where they pressed). Later, the result says which were approved; which got no answer (they may have
 * been approved); and which were never sent.
 */
export async function approveInBatches(products: M.ApproveProductsBody['products'], send: (reviews: Review[]) => Promise<WireAnswer>): Promise<M.ApproveProductsResult> {
  const result: M.ApproveProductsResult = { approved: [], failed: [] }
  const unanswered = (items: M.ApproveProductsBody['products'], code: 'unconfirmed' | 'not_sent') => result.failed.push(...items.map(({ id }) => ({ id, code, message: '' })))
  for (let start = 0; start < products.length; start += BULK_BATCH) {
    const batch = products.slice(start, start + BULK_BATCH)
    let answer: WireAnswer
    try {
      answer = await send(batch.map(({ review_id, version }) => ({ review_id, version })))
    } catch (error) {
      if (start === 0) throw error
      // A 4xx refused the whole request; with no answer, or a 5xx, part of it may have gone through.
      const refused = error instanceof ApiError && error.status >= 400 && error.status < 500
      unanswered(batch, refused ? 'not_sent' : 'unconfirmed')
      unanswered(products.slice(start + BULK_BATCH), 'not_sent')
      break
    }
    const byReview = new Map(answer.results.map((r) => [r.review_id, r]))
    for (const product of batch) {
      const found = byReview.get(product.review_id)
      if (!found) unanswered([product], 'unconfirmed')
      else if (found.outcome === 'approved') result.approved.push({ id: product.id, at: found.at ?? '' })
      else {
        const code = found.code ?? ''
        result.failed.push({ id: product.id, code: Object.hasOwn(CODES, code) ? CODES[code]! : 'other', message: found.message ?? '' })
      }
    }
  }
  return result
}
