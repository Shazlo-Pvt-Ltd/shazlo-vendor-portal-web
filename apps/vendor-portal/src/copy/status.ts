import type { PillStatus } from '@shazlo/ui'
import type { Schemas } from '../api/model'

// The one set of words a seller sees for where something stands in review. Every pill, tab,
// figure, count row and heading that names a status takes its word from here. Sentences may still
// say what the team did ("Sent back today, 11:40"). The admin names the same states its own way;
// those are @shazlo/ui's default pill labels, never shown to sellers.
export const sellerStatus = {
  live: 'Live',
  inReview: 'In review',
  needsChanges: 'Needs changes',
  changesInReview: 'Changes in review',
  changesSentBack: 'Changes sent back',
  publishing: 'Publishing',
  draft: 'Draft',
  drafts: 'Drafts',
  archived: 'Archived',
  suspended: 'Suspended',
} as const

// What the team decided on one submission. Review status keeps every past decision, so its tabs, and
// the pill on a rejection the seller has already answered, say what happened, not how things stand.
export const decisionWords = { approved: 'Approved', rejected: 'Sent back' } as const

// The word for what our team approved: live, unless the seller's own account still waits for
// approval (`held`). Shoppers see nothing of it until then, so it is only approved.
export const approvedWord = (held: boolean) => (held ? decisionWords.approved : sellerStatus.live)

// A product's status: the list, the editor and the filters. While the account waits for approval,
// `approved` reads approvedWord(true) instead.
export const productStatusWords = {
  draft: sellerStatus.draft,
  pending_review: sellerStatus.inReview,
  approved: sellerStatus.live,
  rejected: sellerStatus.needsChanges,
  archived: sellerStatus.archived,
} as const satisfies Record<Schemas['ProductStatus'], string>

// The word on each pill (components/StatusPill). Every look @shazlo/ui has needs one, so a new
// look cannot fall back to the admin's word.
export const pillLabel = {
  live: sellerStatus.live,
  pending: sellerStatus.inReview,
  sentBack: sellerStatus.needsChanges,
  editInReview: sellerStatus.changesInReview,
  draft: sellerStatus.draft,
  publishing: sellerStatus.publishing,
  archived: sellerStatus.archived,
  suspended: sellerStatus.suspended,
} as const satisfies Record<PillStatus, string>
