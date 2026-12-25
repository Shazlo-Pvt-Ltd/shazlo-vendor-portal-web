import { describe, expect, it } from 'vitest'
import type { components } from '../schema'
import { toAdminSummary } from './summary'

type Wire = components['schemas']['AdminSummaryOut']
type Recent = components['schemas']['RecentDecisionOut']

const recent = (over: Partial<Recent> = {}): Recent => ({
  id: 'r1',
  kind: 'product',
  review_id: 'r1',
  subject_id: 'p1',
  title: 'Handloom Shirt',
  vendor_id: 'v1',
  vendor_name: 'Kalki Studio',
  decision: 'approved',
  at: '2026-11-01T10:00:00Z',
  reviewer_id: 'aaaa',
  ...over,
})
const wire = (over: Partial<Wire> = {}): Wire => ({
  waiting: { product: 4, brand_page: 1, application: 2, over_24h: 3 },
  decisions: { decided_today: 6, median_minutes: 95 },
  resubmissions: 2,
  commission_proposals: 1,
  publishing: { delivered_24h: 38, waiting: 2, retrying: 1, failed: 0 },
  recent: [recent()],
  ...over,
})

describe('toAdminSummary', () => {
  it('gives the screens their figures, the whole queue added up', () => {
    const s = toAdminSummary(wire())
    expect(s.queue).toEqual({ all: 7, product: 4, brand_page: 1, application: 2, over_24h: 3 })
    expect([s.decided_today, s.median_minutes, s.resubmissions, s.commission_proposals]).toEqual([6, 95, 2, 1])
    expect(s.publishing).toEqual({ delivered_24h: 38, waiting: 2, retrying: 1, failed: 0 })
    expect(s.recent).toEqual([
      { id: 'r1', kind: 'product', review_id: 'r1', subject_id: 'p1', title: 'Handloom Shirt', vendor: { id: 'v1', name: 'Kalki Studio' }, decision: 'approved', at: '2026-11-01T10:00:00Z', reviewer: 'Reviewer' },
    ])
  })

  it('names a reviewer even when none was recorded, and passes a kind through', () => {
    const [d] = toAdminSummary(wire({ recent: [recent({ kind: 'commission', review_id: null, reviewer_id: null })] })).recent
    expect([d!.reviewer, d!.kind, d!.review_id]).toEqual(['Reviewer', 'commission', null])
  })

  it('keeps no median as none', () => {
    expect(toAdminSummary(wire({ decisions: { decided_today: 0, median_minutes: null } })).median_minutes).toBeNull()
  })
})
