import { describe, expect, it } from 'vitest'
import type { components } from '../schema'
import { toApplication, toCheck, toHistory, toSummary, toVendorDetail, toVendorPage, toVendorStatus } from './vendors'

type Detail = components['schemas']['VendorDetailOut']
type Store = components['schemas']['StoreDetailsOut']

const AT = '2026-10-01T09:00:00Z'
const LATER = '2026-10-02T09:00:00Z'

const vendor = (changes: Partial<Detail> = {}): Detail => ({
  id: 'v1', name: 'Indigo', slug: 'indigo', contact_name: 'Asha', email: 'owner@indigo.test', phone: '+919876543210', product_type: 'apparel',
  website_or_instagram: '@indigo', price_min_paise: 1, price_max_paise: 2, status: 'pending', status_reason: null, status_changed_at: null, status_changed_by: null, created_at: AT,
  commission: { state: 'not_set', agreed_bps: null, proposed_bps: null, note: null, updated_at: null, rules: { max_bps: 4000, step_bps: 1 } },
  city: null, sells: null, live_products: 0, info_requested_at: null, owner_email_verified: true, events: [], commission_events: [], brand_live: false, checks: [], terms_accepted_at: null, price_rule_accepted_at: null,
  ...changes,
})

const noStore: Store = { brand_name: 'Indigo', sells: null, city: null, instagram_or_website: null, contact: null, delivery: null, returns: null, pay_on_delivery: null, payout: null, business: { legal_name: null, gstin: null }, missing: ['brand'], complete: false, updated_at: null }

describe('vendor adapters', () => {
  it('reads every status, and a pending vendor by whether it was asked for more', () => {
    expect(toVendorStatus('pending', null)).toBe('applied')
    expect(toVendorStatus('pending', AT)).toBe('under_review')
    for (const status of ['approved', 'rejected', 'suspended']) expect(toVendorStatus(status, null)).toBe(status)
    expect(toVendorStatus('on_hold', null)).toBe('on_hold')
  })

  it('maps a row, with blanks for what the brand has not said', () => {
    expect(toSummary(vendor())).toMatchObject({ brand_name: 'Indigo', owner_name: 'Asha', city: '', sells: '', status: 'applied', since: AT, commission_bps: null })
  })

  it('lists a vendor that moved between two pages once', () => {
    const counts = { all: 1, applied: 1, under_review: 0, approved: 0, rejected: 0, suspended: 0, rate_to_review: 0 }
    const page = { items: [vendor()], total: 2, limit: 1, offset: 0, counts, cities: ['Bhuj'] }
    expect(toVendorPage([page, { ...page, offset: 1 }])).toMatchObject({ items: [{ id: 'v1' }], counts, cities: ['Bhuj'] })
  })

  it('shows the price rule as agreed once the brand accepted it, and "Not given" before', () => {
    expect(toApplication(vendor({ price_rule_accepted_at: AT }), noStore).agreed_price_rule).toBe(true)
    expect(toApplication(vendor(), noStore).agreed_price_rule).toBeNull()
  })

  it('keeps a vendor without store details readable', () => {
    expect(toApplication(vendor(), noStore)).toEqual({
      instagram_or_website: '@indigo', delivery: null, returns: null, pay_on_delivery: null, payout: null, legal_name: null, gst_number: null,
      proposed_commission_bps: null, agreed_terms: false, agreed_price_rule: null, applied_at: AT,
    })
  })

  it('maps saved store details', () => {
    const store: Store = {
      ...noStore,
      delivery: { mode: 'shazlo', pickup_address: { line1: '14 Pol Road', area: 'Khadia', city: 'Ahmedabad', pin: '380001' } },
      returns: { window_days: 0, condition: null, refund_days: null },
      pay_on_delivery: { cash: true, upi: false },
      payout: { method: 'bank', holder_name: 'Asha', bank_name: null, account_last4: '4821', ifsc: 'HDFC0000146' },
    }
    expect(toApplication(vendor(), store)).toMatchObject({
      delivery: { by: 'shazlo', pickup_address: { line: '14 Pol Road' } },
      returns: { window_days: 0, condition: null, refund_days: null },
      pay_on_delivery: { cash: true, upi: false },
      payout: { method: 'bank', account_holder: 'Asha', bank_name: 'Not given' },
    })
    expect(toApplication(vendor(), { ...noStore, delivery: { mode: 'own', areas: { all_india: false, places: ['Bhuj'] }, delivery_days: '2_3' }, payout: { method: 'upi', upi_id: 'as•••@ok' } })).toMatchObject({
      delivery: { by: 'own', all_india: false, places: ['Bhuj'], days: '2_3' },
      payout: { method: 'upi', upi_masked: 'as•••@ok' },
    })
  })

  it('words the checks', () => {
    expect(toCheck({ code: 'duplicate_contact', ok: true, compared: 1, value: null })).toEqual({ label: 'No other vendor uses this email or phone', ok: true, note: 'Checked against 1 vendor' })
    expect(toCheck({ code: 'gst_format', ok: false, compared: null, value: '07AAA' })).toMatchObject({ ok: false, note: expect.stringContaining('07AAA is not a GST number') })
  })

  it('shows a check it does not know as sent, never as the duplicate check', () => {
    const later = (ok: boolean, value: string | null) => toCheck({ code: 'blocked_sellers' as 'gst_format', ok, compared: null, value })
    expect(later(false, null)).toEqual({ label: 'blocked_sellers', ok: false, note: '' })
    expect(later(true, 'No match')).toEqual({ label: 'blocked_sellers', ok: true, note: 'No match' })
  })

  it('joins the status and commission histories, newest first, an approval above its rate', () => {
    const event = (from_status: string | null, to_status: string, created_at: string, reason: string | null = null, actor_type = 'admin') => ({ from_status, to_status, created_at, reason, actor_type, actor_id: 'a1' })
    const history = toHistory(
      vendor({
        events: [event(null, 'pending', AT, null, 'vendor'), event('pending', 'pending', AT, 'Which?'), event('pending', 'approved', LATER)],
        commission_events: [{ action: 'set', actor_type: 'admin', actor_id: 'a1', agreed_bps_before: 1000, agreed_bps: 1250, proposed_bps: null, note: 'On a call', created_at: LATER }],
      }),
    )
    expect(history.map((h) => [h.event, h.by, h.note])).toEqual([
      ['invited', 'Reviewer', undefined],
      ['commission_set', 'Reviewer', '12.5% (was 10%) · On a call'],
      ['info_requested', 'Reviewer', 'Which?'],
      ['applied', 'Asha', undefined],
    ])
  })

  it('shows a product without a price or submission time, with the photos it lacks', () => {
    const product = { id: 'p1', title: 'Kurta', status: 'rejected', price_paise: null, thumbnail_url: null, submitted_at: null, review_id: null, version: null, photos_missing: 3 }
    expect(toVendorDetail(vendor(), noStore, [product, product]).products).toEqual([{ id: 'p1', title: 'Kurta', status: 'rejected', price_paise: 0, thumbnail_url: null, submitted_at: '', photos_missing: 3, review_id: null, version: null }])
  })
})
