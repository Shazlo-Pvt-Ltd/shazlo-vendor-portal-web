import { Banner } from '@shazlo/ui'
import { useSubmissions } from '../../../api/queries'
import { productEditorCopy } from '../../../copy/productEditor'
import { formatRelative } from '../../../lib/format'

const copy = productEditorCopy

// The reviewer's reason, in the reviewer's words.
export function SentBackBanner({ reason, at }: { reason: string; at?: string | null }) {
  return (
    <Banner tone="warning" title={`“${reason}”`}>
      {copy.banners.reviewedBy(at ? formatRelative(at) : '')}
    </Banner>
  )
}

/**
 * vendor-api makes a new version of a sent-back product on its first save, and the product then
 * reads as a draft without the reason. Opened again, the reason comes from the latest decision on
 * it in the review list (`/v1/vendor/submissions`), by its id or its code. For a live product, `since`
 * is when it went live: what was said before that is settled.
 */
export function ReworkReason({ productId, code, since }: { productId: string; code: string; since?: string }) {
  const decisions = useSubmissions({ subject: 'product', status: 'rejected', limit: 100 })
  const latest = decisions.data?.items.find((s) => s.status === 'rejected' && (s.productId === productId || (s.code ?? '').toLowerCase() === code.toLowerCase()))
  if (!latest?.reason || (since && !(Date.parse(latest.decidedAt ?? '') > Date.parse(since)))) return null
  return <SentBackBanner reason={latest.reason} at={latest.decidedAt} />
}
