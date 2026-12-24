import type * as M from '../model'
import type { components } from '../schema'
import { vendorDetailCopy } from '../../copy/vendors'
import { formatRate } from '../../lib/commission'
import { toCommission } from './commission'

// vendor-api's vendor routes (services/vendor-api/vendor_api/api/admin_vendors.py) as the vendor list
// and the vendor page read them. The page is three answers: the vendor, its store details and its
// products.
type VendorOut = components['schemas']['VendorOut']
type PageOut = components['schemas']['VendorPageOut']
type DetailOut = components['schemas']['VendorDetailOut']
type StoreOut = components['schemas']['StoreDetailsOut']
// `photos_missing` is proposed (openapi/proposed.yaml): vendor-api cannot tell until it has named photo slots.
type ProductOut = components['schemas']['VendorProductOut'] & { photos_missing?: number }
type Rec = Record<string, unknown>

// Admins are ids here, not names (identity-api holds them), as on the review pages.
const REVIEWER = 'Reviewer'
const SYSTEM = 'Shazlo'

const rec = (value: unknown): Rec => (value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Rec) : {})
const text = (value: unknown): string => (typeof value === 'string' ? value : '')

/** "pending" is an application: "under_review" once it was asked for more. An unknown status is kept as sent. */
export function toVendorStatus(status: string, infoRequestedAt: string | null): M.VendorStatus {
  if (status === 'pending') return infoRequestedAt ? 'under_review' : 'applied'
  return status as M.VendorStatus
}

export function toSummary(wire: VendorOut): M.VendorSummary {
  const commission = toCommission(wire.commission)
  return {
    id: wire.id,
    brand_name: wire.name,
    owner_name: wire.contact_name,
    email: wire.email,
    phone: wire.phone,
    city: wire.city ?? '',
    sells: wire.sells ?? '',
    status: toVendorStatus(wire.status, wire.info_requested_at),
    live_products: wire.live_products,
    // When the brand applied.
    since: wire.created_at,
    commission_bps: commission.agreed_bps,
    commission,
  }
}

/** Every page of the list as one, in the server's order. A vendor that moved between two requests is listed once. */
export function toVendorPage(pages: PageOut[]): M.VendorPage {
  const byId = new Map(pages.flatMap((page) => page.items).map((item) => [item.id, item]))
  const { counts, cities } = pages[0]!
  return { items: [...byId.values()].map(toSummary), counts, cities }
}

function toDelivery(value: unknown): M.Delivery | null {
  const d = rec(value)
  if (d.mode === 'shazlo') {
    const p = rec(d.pickup_address)
    return { by: 'shazlo', pickup_address: { line: text(p.line1), area: text(p.area), city: text(p.city), pin: text(p.pin) } }
  }
  if (d.mode !== 'own') return null
  const areas = rec(d.areas)
  const places = Array.isArray(areas.places) ? areas.places.map(text).filter(Boolean) : []
  return { by: 'own', all_india: areas.all_india === true, places, days: text(d.delivery_days) as Extract<M.Delivery, { by: 'own' }>['days'] }
}

function toReturns(value: unknown): M.Returns | null {
  const r = rec(value)
  if (typeof r.window_days !== 'number') return null
  return {
    window_days: r.window_days as M.Returns['window_days'],
    condition: (text(r.condition) || null) as M.Returns['condition'],
    refund_days: (typeof r.refund_days === 'number' ? r.refund_days : null) as M.Returns['refund_days'],
  }
}

function toPayout(value: unknown): M.Payout | null {
  const p = rec(value)
  if (p.method === 'upi') return { method: 'upi', upi_masked: text(p.upi_id) }
  if (p.method !== 'bank') return null
  return { method: 'bank', account_holder: text(p.holder_name), account_last4: text(p.account_last4), ifsc: text(p.ifsc), bank_name: text(p.bank_name) || vendorDetailCopy.notGiven }
}

export function toApplication(vendor: DetailOut, store: StoreOut): M.Application {
  return {
    instagram_or_website: store.instagram_or_website || vendor.website_or_instagram || null,
    delivery: toDelivery(store.delivery),
    returns: toReturns(store.returns),
    pay_on_delivery: store.pay_on_delivery ? { cash: store.pay_on_delivery.cash === true, upi: store.pay_on_delivery.upi === true } : null,
    payout: toPayout(store.payout),
    legal_name: store.business.legal_name || null,
    gst_number: store.business.gstin || null,
    // The brand's first proposal; vendor-api takes none at sign-up, so it is the first one made.
    proposed_commission_bps: vendor.commission_events.find((e) => e.action === 'proposed')?.proposed_bps ?? toCommission(vendor.commission).proposed_bps,
    agreed_terms: vendor.terms_accepted_at !== null,
    // Null for a brand that signed up before the rule was asked: "Not given", never "refused".
    agreed_price_rule: vendor.price_rule_accepted_at ? true : null,
    applied_at: vendor.created_at,
  }
}

export function toCheck(check: DetailOut['checks'][number]): M.VendorDetail['checks'][number] {
  const copy = vendorDetailCopy.checks
  if (check.code === 'gst_format') {
    const value = check.value ?? ''
    return { label: copy.gst.label, ok: check.ok, note: check.ok ? copy.gst.ok(value) : copy.gst.bad(value) }
  }
  if (check.code === 'duplicate_contact') {
    return { label: copy.duplicate.label, ok: check.ok, note: check.ok ? copy.duplicate.ok(check.compared ?? 0) : copy.duplicate.bad }
  }
  // A check vendor-api added after this build is shown as sent, never worded as another one.
  return { label: check.code, ok: check.ok, note: check.value ?? '' }
}

type Entry = M.History[number]

function statusEntry(e: DetailOut['events'][number], owner: string): Entry | null {
  const by = e.actor_type === 'admin' ? REVIEWER : e.actor_type === 'vendor' ? owner : SYSTEM
  const entry = (event: Entry['event']): Entry => ({ at: e.created_at, event, by, ...(e.reason ? { note: e.reason } : {}) })
  if (e.to_status === 'pending') {
    if (e.from_status === null) return entry('applied')
    return e.from_status === 'pending' ? entry('info_requested') : null
  }
  if (e.to_status === 'approved') return entry(e.from_status === 'suspended' ? 'reactivated' : 'invited')
  if (e.to_status === 'rejected' || e.to_status === 'suspended') return entry(e.to_status)
  return null
}

const COMMISSION_EVENTS: Record<string, Entry['event']> = { proposed: 'commission_proposed', approved: 'commission_approved', sent_back: 'commission_sent_back', set: 'commission_set' }

function commissionEntry(e: DetailOut['commission_events'][number], owner: string): Entry | null {
  const event = COMMISSION_EVENTS[e.action]
  if (!event) return null
  const rate = e.action === 'proposed' ? e.proposed_bps : e.action === 'sent_back' ? null : e.agreed_bps
  const was = rate != null && e.action !== 'proposed' && e.agreed_bps_before != null ? ` (was ${formatRate(e.agreed_bps_before)})` : ''
  const note = [rate == null ? '' : `${formatRate(rate)}${was}`, e.note ?? ''].filter(Boolean).join(' · ')
  return { at: e.created_at, event, by: e.actor_type === 'admin' ? REVIEWER : owner, ...(note ? { note } : {}) }
}

/** The status and commission histories as one, newest first. */
export function toHistory(vendor: DetailOut): M.History {
  const owner = vendor.contact_name
  // Commission first: an approval sets the rate in the same instant, and the approval reads on top.
  const entries = [...vendor.commission_events.map((e) => commissionEntry(e, owner)), ...vendor.events.map((e) => statusEntry(e, owner))].filter((e): e is Entry => e !== null)
  return entries.sort((a, b) => Date.parse(a.at) - Date.parse(b.at)).reverse()
}

export function toProduct(wire: ProductOut): M.VendorDetail['products'][number] {
  // Without `photos_missing` nothing is reported missing.
  return { id: wire.id, title: wire.title, status: wire.status, price_paise: wire.price_paise ?? 0, thumbnail_url: wire.thumbnail_url, submitted_at: wire.submitted_at ?? '', photos_missing: wire.photos_missing ?? 0, review_id: wire.review_id ?? null, version: wire.version ?? null }
}

export function toVendorDetail(vendor: DetailOut, store: StoreOut, products: ProductOut[]): M.VendorDetail {
  return {
    ...toSummary(vendor),
    application: toApplication(vendor, store),
    checks: vendor.checks.map(toCheck),
    products: [...new Map(products.map((p) => [p.id, p])).values()].map(toProduct),
    brand_live: vendor.brand_live,
    history: toHistory(vendor),
  }
}
