import type * as M from '../model'
import type { components } from '../schema'

// vendor-api's `GET /v1/admin/summary` (services/vendor-api/vendor_api/api/admin_summary.py) as the
// dashboard, the queue's header and the Publishing figures read it.
type Wire = components['schemas']['AdminSummaryOut']

// The server records who decided as an identity-api admin id; this module never looks names up.
const REVIEWER = 'Reviewer'

export function toAdminSummary(wire: Wire): M.Summary {
  const { product, brand_page, application, over_24h } = wire.waiting
  return {
    queue: { all: product + brand_page + application, product, brand_page, application, over_24h },
    decided_today: wire.decisions.decided_today,
    median_minutes: wire.decisions.median_minutes,
    resubmissions: wire.resubmissions,
    commission_proposals: wire.commission_proposals,
    publishing: wire.publishing,
    recent: wire.recent.map((d) => ({
      id: d.id,
      kind: d.kind,
      review_id: d.review_id,
      subject_id: d.subject_id,
      title: d.title,
      vendor: { id: d.vendor_id, name: d.vendor_name },
      decision: d.decision,
      at: d.at,
      reviewer: REVIEWER,
    })),
  }
}
