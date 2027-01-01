import { http, HttpResponse, type HttpResponseResolver } from 'msw'
import { ADMIN_IDS, aggregateOf, brandReviewId, checksFor, eventId, percent, productReviewId, type BrandRecord, type CommissionRules, type MockVendorApi, type OutboxRecord, type ProductRecord, type VendorRecord } from './db'
import { createOrderHandlers } from './orderHandlers'
import type * as S from './types'

const QUEUE_URL = '*/v1/admin/queue'
const REVIEWS_URL = '*/v1/admin/reviews/:id'
const BULK_URL = '*/v1/admin/reviews/bulk-approve'
const OUTBOX_URL = '*/v1/admin/outbox'
const VENDORS_URL = '*/v1/admin/vendors'
const VENDOR_URL = '*/v1/admin/vendors/:id'
const VENDOR_PRODUCTS_URL = '*/v1/admin/vendors/:id/products'
const VENDOR_ACTION_URL = '*/v1/admin/vendors/:id/:action'
const STORE_DETAILS_URL = '*/v1/admin/vendors/:id/store-details'
const SIZE_CHART_URL = '*/v1/admin/vendors/:id/size-charts/:group'
const SIZE_CHART_GROUPS = ['bottoms', 'tops', 'dresses', 'jackets']
const CHART_ASSET_ID = 'c4a27000-0000-4000-8000-000000000001'
const REASON_CODES = ['photos', 'try_on_photos', 'price', 'category', 'prohibited', 'description', 'brand_images', 'contact_details', 'other']
const COMMISSION_URL = '*/v1/admin/vendors/:id/commission/:step'
const REASON_MIN = 10
const NOTE_MAX = 600
// The publishing contract's cap (ADR 0003): the request models take no rate above it; the commission
// rules (#351) narrow it.
const CONTRACT_MAX_BPS = 4000
// The most reviews one bulk approval takes.
const BULK_MAX = 100
const INACTIVE: Partial<Record<S.VendorStatus, string>> = { suspended: 'is suspended', rejected: 'was rejected' }

// Tokens come from the identity mock's token exchange: mock.vendor-api.<adminId>.<name>.<expEpochSeconds>
export function mockModuleToken(admin: { id: string; name: string }, expiresAt: number) {
  return `mock.vendor-api.${admin.id}.${encodeURIComponent(admin.name)}.${expiresAt}`
}

function reviewerFrom(header: string | null, now: Date): { id: string; name: string } | null {
  const parts = header?.replace(/^Bearer /, '').split('.') ?? []
  if (parts.length !== 5 || parts[0] !== 'mock' || parts[1] !== 'vendor-api') return null
  if (Number(parts[4]) * 1000 < now.getTime()) return null
  return { id: parts[2]!, name: decodeURIComponent(parts[3]!) }
}

// The deciding admins of the seed, as identity-api knows them. vendor-api stores an admin's id, never
// their name: the shell asks identity-api for the names (GET /v1/admins/names).
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const SEED_REVIEWERS: Record<string, string> = { 'Naman Sinha': ADMIN_IDS.naman, 'Priya Mehta': ADMIN_IDS.priya, 'Rahul Desai': ADMIN_IDS.rahul, 'Sneha Iyer': ADMIN_IDS.sneha, 'Kabir Shah': ADMIN_IDS.kabir }

// vendor-api's queue cursor: opaque to the screens, the last item's time and id.
const toCursor = (at: string, id: string) => btoa(`${Date.parse(at)}|${id}`)
function fromCursor(cursor: string): { at: number; id: string } | null {
  try {
    const [at, id] = atob(cursor).split('|')
    return at && id && Number.isFinite(Number(at)) && UUID.test(id) ? { at: Number(at), id } : null
  } catch {
    return null
  }
}

// vendor-api's envelope: {error: {code, message, request_id, details?}}; a 422 lists pydantic-style problems.
// The codes are vendor-api's own (vendor_not_found, review_not_found, outbox_event_not_found, the 409s);
// `not_found` is what it answers for a route it does not have.
function fail(status: number, code: string, message: string, fields?: Record<string, string>, where: 'body' | 'query' = 'body') {
  const details = fields ? Object.entries(fields).map(([field, msg]) => ({ loc: [where, field], msg, type: 'value_error' })) : undefined
  const request_id = crypto.randomUUID()
  return HttpResponse.json({ error: { code, message, request_id, ...(details ? { details } : {}) } }, { status, headers: { 'X-Request-Id': request_id } })
}

const ref = (v: VendorRecord): S.VendorRef => ({ id: v.id, name: v.brand_name })

// "Enter a commission from 0% to 40%, with up to 2 decimals." (services/commission.py `Rules.message`).
export function rulesMessage(rules: CommissionRules): string {
  const decimals = rules.step_bps === 1 ? 2 : rules.step_bps === 10 ? 1 : 0
  return `Enter a commission from 0% to ${percent(rules.max_bps)}, ${decimals === 0 ? 'in whole numbers' : `with up to ${decimals} decimal${decimals === 1 ? '' : 's'}`}.`
}

const allowed = (bps: number, rules: CommissionRules) => Number.isInteger(bps) && bps >= 0 && bps <= rules.max_bps && bps % rules.step_bps === 0

// A rate from the admin: whole basis points the commission rules in the database allow (#351).
function rateProblem(bps: unknown, rules: CommissionRules) {
  // vendor-api's StrictInt: a number, never a numeric string.
  if (typeof bps !== 'number' || !Number.isInteger(bps) || bps < 0 || bps > CONTRACT_MAX_BPS) return fail(422, 'validation_error', 'Check the commission.', { commission_bps: rulesMessage(rules) })
  if (!allowed(bps, rules)) return fail(422, 'validation_error', 'Request validation failed', { commission_bps: rulesMessage(rules) })
  return null
}

// The brand's commission as vendor-api answers it: with the rules a new rate must follow.
const commissionOut = (db: MockVendorApi, v: VendorRecord) => ({ ...v.commission, rules: { ...db.commissionRules } })

type BulkItem = { review_id: string; version: number }

// A bulk approval's list, as vendor-api's BulkApproveRequest reads it: 1 to 100 reviews, each once, each
// with the version the reviewer saw. Anything else is a 422 and nothing is approved.
function bulkProblem(body: unknown): { items: BulkItem[] } | { problem: ReturnType<typeof fail> } {
  const invalid = (message: string) => ({ problem: fail(422, 'validation_error', 'The request is not valid', { reviews: message }) })
  const reviews = (body as { reviews?: unknown } | null)?.reviews
  if (!Array.isArray(reviews) || reviews.length === 0) return invalid('Choose at least one review to approve.')
  if (reviews.length > BULK_MAX) return invalid(`Approve up to ${BULK_MAX} reviews at a time.`)
  const wellFormed = (item: unknown): item is BulkItem => {
    const { review_id, version, ...rest } = (item ?? {}) as Record<string, unknown>
    return typeof review_id === 'string' && UUID.test(review_id.toLowerCase()) && Number.isInteger(version) && (version as number) >= 1 && Object.keys(rest).length === 0
  }
  if (!reviews.every(wellFormed)) return invalid('Each review needs its id and the version you saw.')
  if (new Set(reviews.map((r) => r.review_id.toLowerCase())).size !== reviews.length) return invalid('List each review only once.')
  return { items: reviews.map((r) => ({ review_id: r.review_id.toLowerCase(), version: r.version })) }
}

// The product review page's rule (vendor-admin ProductPhotos): front, back, detail and worn photos,
// and 5 try-on photos. How many of those a version lacks.
const REQUIRED_SLOTS: S.ProductPhoto['slot'][] = ['front', 'back', 'detail', 'worn']
const TRY_ONS = 5
function photosMissing(version: ProductRecord['submitted']) {
  const slots = new Set(version.photos.map((photo) => photo.slot))
  return REQUIRED_SLOTS.filter((slot) => !slots.has(slot)).length + Math.max(0, TRY_ONS - version.try_on_photos.length)
}

export function createVendorApiHandlers(getDb: () => MockVendorApi) {
  const iso = () => getDb().now().toISOString()
  const vendorOf = (id: string) => getDb().vendors.find((v) => v.id === id)!

  // The reviewer always comes from the token (ADR 0009).
  const reviewerIds = new Map(Object.entries(SEED_REVIEWERS))
  const guarded = (resolver: (info: Parameters<HttpResponseResolver>[0], reviewer: string) => ReturnType<HttpResponseResolver>): HttpResponseResolver => (info) => {
    const reviewer = reviewerFrom(info.request.headers.get('authorization'), getDb().now())
    if (!reviewer) return fail(401, 'unauthorized', 'Your session has ended. Sign in again.')
    reviewerIds.set(reviewer.name, reviewer.id)
    return resolver(info, reviewer.name)
  }

  function queueItems(db: MockVendorApi): S.QueueItem[] {
    const items: S.QueueItem[] = []
    // A suspended or rejected vendor's submissions cannot be approved: they are not waiting while it is so.
    const active = (vendorId: string) => !INACTIVE[vendorOf(vendorId).status]
    for (const p of db.products.filter((x) => x.status === 'pending_review' && active(x.vendorId))) {
      const v = vendorOf(p.vendorId)
      items.push({ id: productReviewId(p.id), kind: 'product', subject_id: p.id, title: p.submitted.title, detail: p.sku, vendor: ref(v), submitted_at: p.submittedAt, change: p.change, resubmission: p.resubmission, thumbnail_url: p.submitted.photos[0]?.url ?? null })
    }
    for (const b of db.brands.filter((x) => x.status === 'pending_review' && active(x.vendorId))) {
      const v = vendorOf(b.vendorId)
      items.push({ id: brandReviewId(b.vendorId), kind: 'brand_page', subject_id: b.vendorId, title: `${v.brand_name} brand page`, detail: b.live ? 'Edit to a live page' : 'First brand page', vendor: ref(v), submitted_at: b.submittedAt, change: b.live ? 'edit' : 'new', resubmission: 0, thumbnail_url: b.draft.cover_url })
    }
    for (const v of db.vendors.filter((x) => x.status === 'applied' || x.status === 'under_review')) {
      items.push({ id: v.id, kind: 'application', subject_id: v.id, title: v.brand_name, detail: `Vendor application · ${v.city}`, vendor: ref(v), submitted_at: v.application.applied_at, change: 'application', resubmission: 0, thumbnail_url: null })
    }
    return items.sort((a, b) => Date.parse(a.submitted_at) - Date.parse(b.submitted_at))
  }

  // A submission's version: one more than the times it was sent back.
  const productVersion = (p: ProductRecord) => p.resubmission + 1
  const brandVersion = (b: BrandRecord) => (b.live ? 2 : 1)

  const wireStatus = (status: ProductRecord['status']) => (status === 'pending_review' ? 'pending' : status)

  // What each history entry was, as vendor-api's audit trail names it (actors are ids there, not names).
  const eventsOf = (history: S.History, vendorId: string) =>
    [...history].reverse().map((e) => ({ action: e.event, actor_type: e.event === 'submitted' ? 'vendor' : 'admin', actor_id: e.event === 'submitted' ? null : ADMIN_IDS.priya, reason: e.note ?? null, detail: null, created_at: e.at, _vendor: vendorId }))

  const vendorOut = (v: VendorRecord) => ({ id: v.id, name: v.brand_name, slug: v.brand_name.toLowerCase().replace(/[^a-z0-9]+/g, '-'), status: v.status === 'applied' || v.status === 'under_review' ? 'pending' : v.status })

  // A product version as vendor-api's `content`: the variants (one per size and colour) and the images
  // in order, each with its slot. The size chart is not part of a product.
  function productContent(v: S.ProductVersion) {
    const colours = [v.main_colour, ...v.other_colours]
    const images = [...v.photos.map((photo) => ({ photo, angle: photo.slot })), ...(v.try_on_photos ?? []).map((photo) => ({ photo, angle: 'tryon' as const }))]
    return {
      title: v.title,
      description: v.description,
      // As the seller portal saves it: the product type, lower-cased.
      category: v.product_type.toLowerCase(),
      subcategory: v.product_type,
      gender: v.gender,
      fabric: v.material,
      weight_grams: 400,
      returnable: true,
      return_window_days: 7,
      main_colour: v.main_colour.name,
      other_colours: v.other_colours.map((c) => c.name),
      variants: colours.flatMap((c, i) => v.variants.map((x) => ({ sku: i === 0 ? x.sku : `${x.sku}-${c.name.slice(0, 3).toUpperCase()}`, size: x.size, color: c.name, price_paise: v.price_paise, mrp_paise: v.mrp_paise, is_active: true, stock: x.stock ?? 0 }))),
      images: images.map(({ photo, angle }, n) => ({ position: n + 1, asset_id: photo.id, url: photo.url, alt_text: null, angle })),
    }
  }

  function reviewShell(vendor: VendorRecord, id: string, status: ProductRecord['status'], submittedAt: string, version: number, title: string, history: S.History) {
    const decision = history.find((e) => e.event === 'approved' || e.event === 'rejected')
    return {
      id,
      status: wireStatus(status),
      vendor: vendorOut(vendor),
      submitted_by: vendor.id.replace(/^.{8}/, '05e70000'),
      submitted_by_email: vendor.email,
      submitted_at: submittedAt,
      version,
      title,
      reviewer_id: status === 'pending_review' ? null : ADMIN_IDS.priya,
      decided_at: status === 'pending_review' ? null : (decision?.at ?? null),
      reason: status === 'rejected' ? (decision?.note ?? null) : null,
      reason_code: null,
      events: eventsOf(history, vendor.id).map(({ _vendor, ...e }) => e),
    }
  }

  // The fields that differ between two versions (the service also names variants and images one by one).
  const productChanges = (before: Record<string, unknown>, after: Record<string, unknown>) => Object.keys(after).filter((k) => JSON.stringify(before[k]) !== JSON.stringify(after[k])).map((field) => ({ field, before: before[field] ?? null, after: after[field] }))

  function productDetail(p: ProductRecord) {
    const version = productVersion(p)
    return {
      ...reviewShell(vendorOf(p.vendorId), productReviewId(p.id), p.status, p.submittedAt, version, p.submitted.title, p.history),
      subject: 'product',
      product_id: p.id,
      sku: p.sku,
      content: { version, published_at: null, content: productContent(p.submitted) },
      // vendor-api compares with the version that went live only; the version sent back last time is not offered.
      base: p.compareTo && p.compareLabel === 'live' ? { version: Math.max(1, version - 1), published_at: p.submittedAt, content: productContent(p.compareTo) } : null,
      changes: p.compareTo && p.compareLabel === 'live' ? productChanges(productContent(p.compareTo), productContent(p.submitted)) : Object.entries(productContent(p.submitted)).filter(([, v]) => v !== null && !(Array.isArray(v) && v.length === 0)).map(([field, after]) => ({ field, before: null, after })),
      resubmission: p.resubmission,
    }
  }

  // The brand page's fields under vendor-api's names, and which of them differ from the live page.
  const BRAND_WIRE = { tagline: 'tagline', story: 'about', cover_url: 'banner', logo_url: 'logo', instagram: 'instagram_handle', website: 'website_url', based_in: 'based_in' } as const
  function brandContent(profile: S.BrandProfile, vendor: VendorRecord) {
    const asset = (url: string | null, id: string) => (url ? { asset_id: id, url } : null)
    return { brand_name: vendor.brand_name, tagline: profile.tagline, about: profile.story, logo: asset(profile.logo_url, `${vendor.id}-logo`), banner: asset(profile.cover_url, `${vendor.id}-banner`), website_url: profile.website, instagram_handle: profile.instagram.replace(/^@/, ''), based_in: profile.based_in, categories: [], price_min_paise: null, price_max_paise: null }
  }

  function brandDetail(b: BrandRecord) {
    const vendor = vendorOf(b.vendorId)
    const version = brandVersion(b)
    const changes = (Object.keys(BRAND_WIRE) as (keyof typeof BRAND_WIRE)[]).filter((k) => !b.live || b.live[k] !== b.draft[k]).map((k) => ({ field: BRAND_WIRE[k], before: b.live ? b.live[k] : null, after: b.draft[k] }))
    return {
      ...reviewShell(vendor, brandReviewId(b.vendorId), b.status, b.submittedAt, version, `${vendor.brand_name} brand page`, b.history),
      subject: 'brand_profile',
      product_id: null,
      sku: null,
      content: { version, published_at: null, content: brandContent(b.draft, vendor) },
      base: b.live ? { version: 1, published_at: b.submittedAt, content: brandContent(b.live, vendor) } : null,
      changes,
      resubmission: 0,
    }
  }

  // A vendor's delivery as vendor-api's store details answer it (services/vendor_api/services/store_details.py).
  const deliveryOut = (d: S.Delivery) =>
    d.by === 'shazlo' ? { mode: 'shazlo', pickup_address: { line1: d.pickup_address.line, area: d.pickup_address.area, city: d.pickup_address.city, pin: d.pickup_address.pin } } : { mode: 'own', areas: { all_india: d.all_india, places: d.places }, delivery_days: d.days }

  // The review a decision was about, as the queue named it. Some seeded decisions have no record
  // behind them: they have no review to open.
  const reviewIdOf = (db: MockVendorApi, d: MockVendorApi['decisions'][number]) => {
    if (d.kind === 'product') return db.products.some((p) => p.id === d.subjectId) ? productReviewId(d.subjectId) : null
    if (d.kind === 'brand_page') return db.brands.some((b) => b.vendorId === d.vendorId) ? brandReviewId(d.vendorId) : null
    return null
  }

  const findProduct = (db: MockVendorApi, reviewId: string) => db.products.find((p) => productReviewId(p.id) === reviewId)
  const findBrand = (db: MockVendorApi, reviewId: string) => db.brands.find((b) => brandReviewId(b.vendorId) === reviewId)

  function publish(db: MockVendorApi, event: OutboxRecord['event_type'], subject: string, vendor: VendorRecord, extra: Record<string, unknown> = {}) {
    db.seq += 1
    const kind = aggregateOf(event)
    db.outbox.unshift({ id: eventId(db.seq), vendor_id: vendor.id, vendor_name: vendor.brand_name, subject, aggregate_type: kind, aggregate_id: kind === 'vendor' ? vendor.id : eventId(db.seq).replace(/^.{8}/, 'a99e0000'), event_type: event, version: 1, status: 'pending', attempts: 0, next_attempt_at: iso(), locked_at: null, last_error: null, last_attempt_at: null, created_at: iso(), sent_at: null, payload: { event, idempotency_key: `idem_${db.seq}`, vendor_id: vendor.id, subject, occurred_at: iso(), schema: 'docs/adr/0003-contract', ...extra }, history: [] })
  }

  // The agreed rate changed. vendor-api sends the app no event for it.
  function agree(v: VendorRecord, bps: number, note: string | null) {
    v.commission = { state: 'agreed', agreed_bps: bps, proposed_bps: null, note, updated_at: iso() }
  }

  // The mock's worker: what a retry put back in the queue is delivered a little later.
  function deliverDue(db: MockVendorApi) {
    for (const e of db.outbox) {
      if (e.deliver_at === undefined || e.deliver_at > db.now().getTime()) continue
      delete e.deliver_at
      Object.assign(e, { status: 'sent', attempts: e.attempts + 1, last_attempt_at: iso(), sent_at: iso(), last_error: null })
      e.history.push({ created_at: iso(), kind: 'attempt', outcome: 'sent (HTTP 200)', actor_id: null })
    }
  }

  // The four words the list and the figures count by (services/outbox_admin.state_condition).
  const stateOf = (e: OutboxRecord) => (e.status === 'dead' ? 'failed' : e.status === 'sent' ? 'delivered' : e.status === 'pending' && e.attempts === 0 ? 'waiting' : 'retrying')
  const inState = (db: MockVendorApi, state: ReturnType<typeof stateOf>) => db.outbox.filter((e) => stateOf(e) === state).length

  const eventOut = ({ payload: _payload, history: _history, deliver_at: _deliverAt, ...event }: OutboxRecord) => event
  const eventDetail = (e: OutboxRecord) => ({ ...eventOut(e), payload: e.payload, history: e.history })

  function retryEvent(e: OutboxRecord, adminId: string, db: MockVendorApi) {
    const dead = e.status === 'dead'
    if (dead) Object.assign(e, { status: 'pending', attempts: 0 })
    e.next_attempt_at = iso()
    e.deliver_at = db.now().getTime() + 10_000
    e.history.push({ created_at: iso(), kind: 'retry', outcome: dead ? 'put back by an admin' : 'brought forward by an admin', actor_id: adminId })
  }

  // A rate as the seed's history words it ("12.5%") in basis points.
  const bpsOf = (percentText: string | undefined) => (percentText === undefined ? null : Math.round(Number(percentText) * 100))

  // The vendor's histories as vendor-api keeps them: status changes (asking for more information is
  // pending to pending) and commission changes, each oldest first.
  function historiesOf(v: VendorRecord) {
    const events: Record<string, unknown>[] = []
    const commission_events: Record<string, unknown>[] = []
    for (const e of [...v.history].reverse()) {
      const actor = e.event === 'applied' || e.event === 'commission_proposed' ? { actor_type: 'vendor', actor_id: uuid(900) } : { actor_type: 'admin', actor_id: reviewerIds.get(e.by) ?? uuid(2) }
      const status = (from_status: string | null, to_status: string) => events.push({ from_status, to_status, ...actor, reason: e.note ?? null, created_at: e.at })
      const rate = /^([\d.]+)%/.exec(e.note ?? '')?.[1]
      const was = /\(was ([\d.]+)%\)/.exec(e.note ?? '')?.[1]
      const commission = (action: string, agreed: number | null, proposed: number | null, note: string | null) =>
        commission_events.push({ action, ...actor, agreed_bps_before: bpsOf(was), agreed_bps: agreed, proposed_bps: proposed, note, created_at: e.at })
      if (e.event === 'applied') status(null, 'pending')
      else if (e.event === 'info_requested') status('pending', 'pending')
      else if (e.event === 'invited') status('pending', 'approved')
      else if (e.event === 'rejected') status('pending', 'rejected')
      else if (e.event === 'suspended') status('approved', 'suspended')
      else if (e.event === 'reactivated') status('suspended', 'approved')
      else if (e.event === 'commission_proposed') commission('proposed', null, bpsOf(rate), null)
      else if (e.event === 'commission_approved') commission('approved', bpsOf(rate), null, null)
      else if (e.event === 'commission_sent_back') commission('sent_back', null, null, e.note ?? null)
      else if (e.event === 'commission_set') commission('set', bpsOf(rate), null, e.note?.split(' · ')[1] ?? null)
    }
    return { events, commission_events }
  }

  // `VendorOut`: a pending vendor that was asked something is "under review".
  function vendorRow(v: VendorRecord) {
    const pending = v.status === 'applied' || v.status === 'under_review'
    const last = (name: string) => v.history.find((e) => e.event === name)
    const decided = last('invited') ?? last('rejected') ?? last('suspended')
    return {
      id: v.id,
      name: v.brand_name,
      slug: v.brand_name.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
      contact_name: v.owner_name,
      email: v.email,
      phone: v.phone,
      product_type: 'Clothing',
      website_or_instagram: v.application.instagram_or_website,
      price_min_paise: 49_900,
      price_max_paise: 499_900,
      status: pending ? 'pending' : v.status,
      status_reason: v.status === 'rejected' ? (last('rejected')?.note ?? null) : v.status === 'suspended' ? (last('suspended')?.note ?? null) : null,
      status_changed_at: decided?.at ?? null,
      status_changed_by: decided ? (reviewerIds.get(decided.by) ?? null) : null,
      created_at: v.since,
      commission: commissionOut(getDb(), v),
      city: v.city,
      sells: v.sells,
      live_products: v.status === 'approved' ? v.live_products : 0,
      info_requested_at: v.status === 'under_review' ? (last('info_requested')?.at ?? null) : null,
      owner_email_verified: v.email_verified,
    }
  }

  const vendorDetail = (db: MockVendorApi, v: VendorRecord) => ({
    ...vendorRow(v),
    ...historiesOf(v),
    brand_live: v.status === 'approved',
    checks: checksFor(v, db.vendors),
    terms_accepted_at: v.application.agreed_terms ? v.application.applied_at : null,
    price_rule_accepted_at: v.application.agreed_price_rule ? v.application.applied_at : null,
  })

  // The store details with the payout masked, as vendor-api answers them.
  function storeDetails(v: VendorRecord) {
    const a = v.application
    const payout = a.payout.method === 'bank' ? { method: 'bank', holder_name: a.payout.account_holder, bank_name: a.payout.bank_name, account_last4: a.payout.account_last4, ifsc: a.payout.ifsc } : { method: 'upi', upi_id: a.payout.upi_masked }
    return { brand_name: v.brand_name, sells: v.sells, city: v.city, instagram_or_website: a.instagram_or_website, contact: null, delivery: deliveryOut(a.delivery), returns: a.returns, pay_on_delivery: a.pay_on_delivery, payout, business: { legal_name: a.legal_name, gstin: a.gst_number }, missing: [], complete: true, updated_at: null }
  }

  function decide(db: MockVendorApi, kind: S.ItemKind, id: string, title: string, vendorId: string, decision: 'approved' | 'rejected', reviewer: string) {
    db.seq += 1
    // As vendor-api names a recent decision: the review's id, or a numbered application.
    db.decisions.unshift({ id: kind === 'product' ? productReviewId(id) : kind === 'brand_page' ? brandReviewId(vendorId) : `application-${db.seq}`, subjectId: id, kind, title, vendorId, decision, at: iso(), reviewer })
  }

  // Approving a waiting product, on its own or with others: it goes live, its history says who
  // approved it, the app is told (one outbox event, unless the vendor itself still waits for approval)
  // and the decision is recorded.
  function approveProduct(db: MockVendorApi, p: ProductRecord, reviewer: string) {
    p.status = 'approved'
    p.history.unshift({ at: iso(), event: 'approved', by: reviewer })
    const v = vendorOf(p.vendorId)
    v.live_products += p.change === 'new' ? 1 : 0
    if (v.status === 'approved') publish(db, 'product.published', p.submitted.title, v)
    decide(db, 'product', p.id, p.submitted.title, p.vendorId, 'approved', reviewer)
  }

  const inactiveMessage = (vendorId: string) => {
    const why = INACTIVE[vendorOf(vendorId).status]
    return why ? `This vendor ${why}. Reactivate it before approving.` : null
  }

  return [
    ...createOrderHandlers(getDb, (resolver) => guarded((info) => resolver(info)), fail),

    // `GET /v1/admin/summary` (services/vendor-api/vendor_api/api/admin_summary.py).
    http.get('*/v1/admin/summary', guarded(() => {
      const db = getDb()
      deliverDue(db)
      const items = queueItems(db)
      const day = new Date(db.now()).toISOString().slice(0, 10)
      const count = (k: S.ItemKind) => items.filter((i) => i.kind === k).length
      const today = db.decisions.filter((d) => d.at.slice(0, 10) === day).length
      return HttpResponse.json({
        waiting: { product: count('product'), brand_page: count('brand_page'), application: count('application'), over_24h: items.filter((i) => db.now().getTime() - Date.parse(i.submitted_at) > 24 * 3_600_000).length },
        decisions: { decided_today: today, median_minutes: today === 0 ? null : 320 },
        resubmissions: items.filter((i) => i.resubmission > 0).length,
        commission_proposals: db.vendors.filter((v) => v.commission.state === 'proposed').length,
        publishing: {
          delivered_24h: 312 + inState(db, 'delivered'),
          waiting: inState(db, 'waiting'),
          retrying: inState(db, 'retrying'),
          failed: inState(db, 'failed'),
        },
        recent: db.decisions.slice(0, 5).map((d) => ({
          id: d.id,
          kind: d.kind,
          review_id: reviewIdOf(db, d),
          subject_id: d.subjectId,
          title: d.title,
          vendor_id: d.vendorId,
          vendor_name: vendorOf(d.vendorId).brand_name,
          decision: d.decision,
          at: d.at,
          reviewer_id: reviewerIds.get(d.reviewer) ?? null,
        })),
      })
    })),

    // vendor-api's `GET /v1/admin/module-summary` (ADR 0011): what Shazlo One shows for this module, in
    // the shell's shared ModuleSummary shape. The words and paths match services/vendor-api's
    // api/admin_module_summary.py, so the browser demo reads the same as the real service.
    http.get('*/v1/admin/module-summary', guarded(() => {
      const db = getDb()
      const items = queueItems(db)
      const day = new Date(db.now()).toISOString().slice(0, 10)
      const count = (k: S.ItemKind) => items.filter((i) => i.kind === k).length
      const n = (value: number) => value.toLocaleString('en-US')
      const plural = (k: number, one: string, many: string) => (k === 1 ? one : many)
      const waiting = items.length
      const today = db.decisions.filter((d) => d.at.slice(0, 10) === day).length
      deliverDue(db)
      const outbox = (state: ReturnType<typeof stateOf>) => inState(db, state)
      const failed = outbox('failed')
      const open = { label: 'Open publishing', path: '/publishing' }
      const kindLabel: Record<string, string> = { product: 'Product', brand_page: 'Brand page', application: 'Application', commission: 'Commission' }
      const pathOf = (d: MockVendorApi['decisions'][number]) => {
        const reviewId = reviewIdOf(db, d)
        if (d.kind === 'product') return reviewId ? `/review/product/${reviewId}` : '/queue'
        if (d.kind === 'brand_page' && reviewId) return `/review/brand/${reviewId}`
        return `/vendors/${d.vendorId}`
      }
      return HttpResponse.json({
        v: 1,
        badge: { count: waiting, label: `${n(waiting)} waiting` },
        sections: [
          {
            title: 'Vendors',
            icon: 'store',
            action: { label: 'Open review queue', path: '/queue' },
            alert: null,
            figures: [
              { label: 'Waiting', value: waiting, unit: 'count', hint: `Products ${n(count('product'))} · Brand pages ${n(count('brand_page'))} · Applications ${n(count('application'))}`, path: '/queue' },
              { label: 'Waiting over 24 hours', value: items.filter((i) => db.now().getTime() - Date.parse(i.submitted_at) > 24 * 3_600_000).length, unit: 'count', hint: 'Oldest first in the queue', path: '/queue?sort=oldest' },
              { label: 'Decided today', value: today, unit: 'count', hint: 'Approved or sent back since midnight', path: null },
              { label: 'Median time to decision', value: today === 0 ? null : 320, unit: 'minutes', hint: 'From submission to decision', path: null },
            ],
          },
          {
            title: 'Publishing to the app',
            icon: 'send',
            action: open,
            alert: failed > 0 ? { tone: 'warning', text: `${failed} ${plural(failed, 'event did', 'events did')} not reach the app. ${plural(failed, 'It retries', 'They retry')} automatically, or you can retry ${plural(failed, 'it', 'them')} now.`, action: open } : null,
            figures: [
              { label: 'Delivered in the last 24 h', value: 312 + outbox('delivered'), unit: 'count', hint: 'Reached the Shazlo app', path: '/publishing?status=delivered' },
              { label: 'Waiting', value: outbox('waiting'), unit: 'count', hint: 'Sent within a minute', path: '/publishing?status=waiting' },
              { label: 'Retrying', value: outbox('retrying'), unit: 'count', hint: 'The app did not answer yet', path: '/publishing?status=retrying' },
              { label: 'Failed', value: failed, unit: 'count', hint: failed > 0 ? 'Needs a look' : 'Nothing failed', path: '/publishing?status=failed' },
            ],
          },
        ],
        activity: {
          title: 'Recent decisions',
          icon: 'clipboard-check',
          empty: { title: 'No decisions yet', body: 'Approvals and send-backs show here as reviewers make them.' },
          items: db.decisions.slice(0, 5).map((d) => ({
            id: d.id,
            title: d.title,
            subtitle: `${vendorOf(d.vendorId).brand_name} · ${kindLabel[d.kind] ?? d.kind}`,
            status: d.decision === 'approved' ? { tone: 'positive', label: 'Approved' } : { tone: 'attention', label: 'Sent back' },
            at: d.at,
            actor_id: reviewerIds.get(d.reviewer) ?? null,
            path: pathOf(d),
          })),
        },
      })
    })),

    // `GET /v1/admin/queue` as vendor-api serves it (services/vendor-api/vendor_api/api/admin_queue.py):
    // filtered, sorted and paged here; `counts` and `vendors` always describe the whole queue.
    http.get(QUEUE_URL, guarded(({ request }) => {
      const db = getDb()
      const q = new URL(request.url).searchParams
      const limit = q.has('limit') ? Number(q.get('limit')) : 50
      const offset = q.has('offset') ? Number(q.get('offset')) : 0
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) return fail(422, 'validation_error', 'Check the filters.', { limit: 'Use a page size from 1 to 100.' }, 'query')
      if (!Number.isInteger(offset) || offset < 0 || offset > 100_000) return fail(422, 'validation_error', 'Check the filters.', { offset: 'Use an offset from 0 to 100000.' }, 'query')
      const after = q.get('after')
      const cursor = after === null ? null : fromCursor(after)
      if (after !== null && q.has('offset')) return fail(422, 'validation_error', 'The request is not valid', { after: 'Send `after` or `offset`, not both' }, 'query')
      if (after !== null && !cursor) return fail(422, 'validation_error', 'The request is not valid', { after: 'Use the `next_after` of the previous page' }, 'query')
      if ((q.get('q') ?? '').length > 200) return fail(422, 'validation_error', 'Check the filters.', { q: 'Use at most 200 characters.' }, 'query')
      // vendor-api reads the filter as a UUID (any case) and answers 422 for anything else (#336).
      const vendor = q.get('vendor')?.toLowerCase()
      if (vendor && !UUID.test(vendor)) return fail(422, 'validation_error', 'Check the filters.', { vendor: 'Use a vendor id.' }, 'query')
      const all = queueItems(db)
      let items = all
      if (q.get('kind')) items = items.filter((i) => i.kind === q.get('kind'))
      if (vendor) items = items.filter((i) => i.vendor.id === vendor)
      const text = q.get('q')?.trim().toLowerCase()
      if (text) items = items.filter((i) => `${i.title} ${i.detail} ${i.vendor.name}`.toLowerCase().includes(text))
      const age = (i: S.QueueItem) => db.now().getTime() - Date.parse(i.submitted_at)
      if (q.get('submitted') === 'today') items = items.filter((i) => age(i) < 24 * 3_600_000)
      if (q.get('submitted') === '24h') items = items.filter((i) => age(i) >= 24 * 3_600_000 && age(i) < 48 * 3_600_000)
      if (q.get('submitted') === 'older') items = items.filter((i) => age(i) >= 48 * 3_600_000)
      if (q.get('resubmissions') === 'true') items = items.filter((i) => i.resubmission > 0)
      // Same time keeps a fixed order (by id), so paging never repeats or skips an item.
      const order = (a: S.QueueItem, b: S.QueueItem) => Date.parse(a.submitted_at) - Date.parse(b.submitted_at) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
      items = [...items].sort(order)
      if (q.get('sort') === 'newest') items.reverse()
      const count = (k: S.ItemKind) => all.filter((i) => i.kind === k).length
      const vendors = [...new Map(all.map((i) => [i.vendor.id, i.vendor])).values()].sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()))
      // The cursor starts the page after the last item sent, by time and id, so a decision made meanwhile
      // moves nothing.
      const direction = q.get('sort') === 'newest' ? -1 : 1
      const rest = cursor ? items.filter((i) => direction * (Date.parse(i.submitted_at) - cursor.at || (i.id < cursor.id ? -1 : i.id > cursor.id ? 1 : 0)) > 0) : items.slice(offset)
      const page = rest.slice(0, limit)
      const last = page.at(-1)
      const next_after = last && rest.length > limit ? toCursor(last.submitted_at, last.id) : null
      return HttpResponse.json({ items: page, total: items.length, limit, offset, next_after, counts: { all: all.length, product: count('product'), brand_page: count('brand_page'), application: count('application') }, vendors })
    })),

    // `GET /v1/admin/reviews/{review_id}` and the two decisions (services/vendor-api/vendor_api/api/admin_reviews.py).
    http.get(REVIEWS_URL, guarded(({ params }) => {
      const db = getDb()
      const id = String(params.id)
      const p = findProduct(db, id)
      if (p) return HttpResponse.json(productDetail(p))
      const b = findBrand(db, id)
      if (b) return HttpResponse.json(brandDetail(b))
      return fail(404, 'review_not_found', 'Review not found')
    })),

    http.post(`${REVIEWS_URL}/approve`, guarded(async ({ params, request }, reviewer) => {
      const db = getDb()
      const id = String(params.id)
      const body = (await request.json().catch(() => ({}))) as { version?: unknown; reason_code?: unknown }
      if (!Number.isInteger(body.version) || (body.version as number) < 1 || 'reason_code' in body) return fail(422, 'validation_error', 'Check the decision.', { version: 'Send the version you reviewed.' })
      const p = findProduct(db, id)
      const b = p ? undefined : findBrand(db, id)
      if (!p && !b) return fail(404, 'review_not_found', 'Review not found')
      const record = (p ?? b)!
      if (record.status !== 'pending_review') return fail(409, 'review_already_decided', `This review is already ${record.status === 'approved' ? 'approved' : 'rejected'}`)
      const inactive = inactiveMessage(record.vendorId)
      if (inactive) return fail(409, 'vendor_not_active', inactive)
      if (body.version !== (p ? productVersion(p) : brandVersion(b!))) return fail(409, 'stale_review', 'This submission changed after you opened it.')
      if (p) {
        approveProduct(db, p, reviewer)
        return HttpResponse.json(productDetail(p))
      }
      const page = b!
      page.status = 'approved'
      page.live = page.draft
      page.history.unshift({ at: iso(), event: 'approved', by: reviewer })
      const v = vendorOf(page.vendorId)
      if (v.status === 'approved') publish(db, 'brand_profile.published', v.brand_name, v)
      decide(db, 'brand_page', page.vendorId, `${v.brand_name} brand page`, page.vendorId, 'approved', reviewer)
      return HttpResponse.json(brandDetail(page))
    })),

    http.post(`${REVIEWS_URL}/reject`, guarded(async ({ params, request }, reviewer) => {
      const db = getDb()
      const id = String(params.id)
      const body = (await request.json().catch(() => ({}))) as { version?: unknown; reason?: unknown; reason_code?: unknown }
      const reason = typeof body.reason === 'string' ? body.reason.trim() : ''
      if (!Number.isInteger(body.version) || (body.version as number) < 1) return fail(422, 'validation_error', 'Check the decision.', { version: 'Send the version you reviewed.' })
      if (!reason || reason.length > 2000) return fail(422, 'validation_error', 'Tell the seller what to change.', { reason: 'Write a reason of up to 2000 characters.' })
      if (body.reason_code != null && !REASON_CODES.includes(String(body.reason_code))) return fail(422, 'validation_error', 'Choose a reason from the list.', { reason_code: 'Choose a reason from the list.' })
      const p = findProduct(db, id)
      const b = p ? undefined : findBrand(db, id)
      if (!p && !b) return fail(404, 'review_not_found', 'Review not found')
      const record = (p ?? b)!
      if (record.status !== 'pending_review') return fail(409, 'review_already_decided', `This review is already ${record.status === 'approved' ? 'approved' : 'rejected'}`)
      if (body.version !== (p ? productVersion(p) : brandVersion(b!))) return fail(409, 'stale_review', 'This submission changed after you opened it.')
      const withCode = (detail: Record<string, unknown>) => ({ ...detail, reason_code: body.reason_code ?? null })
      if (p) {
        p.status = 'rejected'
        p.history.unshift({ at: iso(), event: 'rejected', by: reviewer, note: reason })
        decide(db, 'product', p.id, p.submitted.title, p.vendorId, 'rejected', reviewer)
        return HttpResponse.json(withCode(productDetail(p)))
      }
      const page = b!
      page.status = 'rejected'
      page.history.unshift({ at: iso(), event: 'rejected', by: reviewer, note: reason })
      const v = vendorOf(page.vendorId)
      decide(db, 'brand_page', page.vendorId, `${v.brand_name} brand page`, page.vendorId, 'rejected', reviewer)
      return HttpResponse.json(withCode(brandDetail(page)))
    })),

    // vendor-api's vendor routes (services/vendor_api/api/admin_vendors.py).
    http.get(STORE_DETAILS_URL, guarded(({ params }) => {
      const v = getDb().vendors.find((x) => x.id === params.id)
      return v ? HttpResponse.json(storeDetails(v)) : fail(404, 'vendor_not_found', 'Vendor not found')
    })),

    http.get(SIZE_CHART_URL, guarded(({ params }) => {
      const db = getDb()
      const group = String(params.group)
      if (!SIZE_CHART_GROUPS.includes(group)) return fail(404, 'not_found', 'There is no size chart for that group: use bottoms, tops, dresses or jackets.')
      if (!db.vendors.some((v) => v.id === params.id)) return fail(404, 'vendor_not_found', 'Vendor not found')
      const saved = db.sizeCharts.find((c) => c.vendorId === params.id && c.group === group)
      return HttpResponse.json({ group, measurements: saved?.measurements ?? {}, photo_asset_id: saved?.photo_url ? CHART_ASSET_ID : null, photo_url: saved?.photo_url ?? null, updated_at: saved?.updated_at ?? null })
    })),

    http.get(VENDORS_URL, guarded(({ request }) => {
      const db = getDb()
      const q = new URL(request.url).searchParams
      const limit = Number(q.get('limit') ?? 25)
      const offset = Number(q.get('offset') ?? 0)
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) return fail(422, 'validation_error', 'Check the request.', { limit: 'Input should be at most 100' }, 'query')
      // Without a status, vendor-api lists the pending ones.
      const status = q.get('status') ?? 'pending'
      let items = db.vendors.filter((v) => status === 'all' || (status === 'pending' ? v.status === 'applied' || v.status === 'under_review' : v.status === status))
      const text = q.get('q')?.trim().toLowerCase()
      if (text) items = items.filter((v) => `${v.brand_name} ${v.owner_name} ${v.email} ${v.phone}`.toLowerCase().includes(text))
      if (q.get('city')) items = items.filter((v) => v.city === q.get('city'))
      if (q.get('commission')) items = items.filter((v) => v.commission.state === q.get('commission'))
      const sort = q.get('sort')
      const byAge = (a: VendorRecord, b: VendorRecord) => Date.parse(b.since) - Date.parse(a.since)
      items = [...items].sort((a, b) =>
        sort === 'name' ? a.brand_name.localeCompare(b.brand_name) : sort === 'products' ? vendorRow(b).live_products - vendorRow(a).live_products || a.brand_name.localeCompare(b.brand_name) : sort === 'newest' || status !== 'pending' ? byAge(a, b) : -byAge(a, b),
      )
      const counts = { all: db.vendors.length, applied: 0, under_review: 0, approved: 0, rejected: 0, suspended: 0, rate_to_review: 0 }
      for (const v of db.vendors) {
        counts[v.status] += 1
        if (v.commission.state === 'proposed') counts.rate_to_review += 1
      }
      return HttpResponse.json({ items: items.slice(offset, offset + limit).map(vendorRow), total: items.length, limit, offset, counts, cities: [...new Set(db.vendors.map((v) => v.city))].sort() })
    })),

    http.get(VENDOR_PRODUCTS_URL, guarded(({ params, request }) => {
      const db = getDb()
      if (!db.vendors.some((x) => x.id === params.id)) return fail(404, 'vendor_not_found', 'Vendor not found')
      const q = new URL(request.url).searchParams
      const limit = Number(q.get('limit') ?? 50)
      const offset = Number(q.get('offset') ?? 0)
      const items = db.products.filter((p) => p.vendorId === params.id).map((p) => ({ id: p.id, title: p.submitted.title, status: p.status, price_paise: p.submitted.price_paise, thumbnail_url: p.submitted.photos[0]?.url ?? null, submitted_at: p.submittedAt, review_id: p.status === 'pending_review' ? productReviewId(p.id) : null, version: p.status === 'pending_review' ? productVersion(p) : null, photos_missing: photosMissing(p.submitted) }))
      return HttpResponse.json({ items: items.slice(offset, offset + limit), total: items.length, limit, offset })
    })),

    http.get(VENDOR_URL, guarded(({ params }) => {
      const db = getDb()
      const v = db.vendors.find((x) => x.id === params.id)
      return v ? HttpResponse.json(vendorDetail(db, v)) : fail(404, 'vendor_not_found', 'Vendor not found')
    })),

    // approve (which also reactivates), reject, suspend and request-info.
    http.post(VENDOR_ACTION_URL, guarded(async ({ params, request }, reviewer) => {
      const db = getDb()
      const action = String(params.action)
      if (!['approve', 'reject', 'suspend', 'request-info'].includes(action)) return fail(404, 'not_found', 'Not found')
      const v = db.vendors.find((x) => x.id === params.id)
      if (!v) return fail(404, 'vendor_not_found', 'Vendor not found')
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>
      const pending = v.status === 'applied' || v.status === 'under_review'
      const refuse = () => fail(409, 'invalid_status_transition', `This vendor is ${pending ? 'pending' : v.status}.`)
      const words = String((action === 'request-info' ? body.message : body.reason) ?? '').trim()
      if (action !== 'approve' && !words) return fail(422, 'validation_error', 'Check the request.', { [action === 'request-info' ? 'message' : 'reason']: 'Field required' })
      if (action === 'approve') {
        if (body.expected_status === 'pending' && !pending) return refuse()
        if (body.expected_status === 'suspended' && v.status !== 'suspended') return refuse()
        if (v.status === 'approved') return refuse()
        if (v.status !== 'suspended' && !v.email_verified) return fail(409, 'owner_email_unverified', 'The owner has not verified their email yet. Approve them once they have')
        if (body.commission_bps !== undefined) {
          const problem = rateProblem(body.commission_bps, db.commissionRules)
          if (problem) return problem
        }
        if (typeof body.owner_email === 'string' && body.owner_email.trim().toLowerCase() !== v.email.toLowerCase()) {
          return fail(422, 'owner_email_change_unsupported', 'Check the request.', { owner_email: 'The login email cannot be changed here yet. Approve with the email they signed up with.' })
        }
        if (pending && v.application.instagram_or_website && body.own_work_confirmed !== true) {
          return fail(422, 'validation_error', 'Request validation failed', { own_work_confirmed: 'Confirm that the Instagram or website shows their own work.' })
        }
        const was = v.status
        v.status = 'approved'
        publish(db, 'vendor.status_changed', v.brand_name, v)
        if (body.commission_bps !== undefined) {
          agree(v, Number(body.commission_bps), null)
          v.history.unshift({ at: iso(), event: 'commission_set', by: reviewer, note: percent(Number(body.commission_bps)) })
        }
        v.history.unshift({ at: iso(), event: was === 'suspended' ? 'reactivated' : 'invited', by: reviewer })
        if (was !== 'suspended') decide(db, 'application', v.id, v.brand_name, v.id, 'approved', reviewer)
      } else if (action === 'reject') {
        if (!pending) return refuse()
        v.status = 'rejected'
        v.history.unshift({ at: iso(), event: 'rejected', by: reviewer, note: words })
        decide(db, 'application', v.id, v.brand_name, v.id, 'rejected', reviewer)
      } else if (action === 'request-info') {
        if (!pending) return refuse()
        v.status = 'under_review'
        v.history.unshift({ at: iso(), event: 'info_requested', by: reviewer, note: words })
      } else {
        if (v.status !== 'approved') return refuse()
        v.status = 'suspended'
        v.history.unshift({ at: iso(), event: 'suspended', by: reviewer, note: words })
        publish(db, 'vendor.status_changed', v.brand_name, v)
      }
      return HttpResponse.json(vendorDetail(db, v))
    })),

    // `POST /v1/admin/vendors/{id}/commission/{approve|send-back|set}` as vendor-api serves it
    // (services/vendor-api/vendor_api/api/admin_commission.py): the answer is the brand's commission,
    // not the vendor. Approve names the proposal the reviewer saw (409 `commission_changed` when it is
    // not the one waiting, 409 `no_proposal` when none waits); only a rejected application is refused.
    http.post(COMMISSION_URL, guarded(async ({ params, request }, reviewer) => {
      const db = getDb()
      const v = db.vendors.find((x) => x.id === params.id)
      if (!v) return fail(404, 'vendor_not_found', 'Vendor not found')
      if (v.status === 'rejected') return fail(409, 'vendor_not_eligible', 'This application was rejected: there is no rate to agree.')
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>
      const before = v.commission.agreed_bps
      const was = before == null ? '' : ` (was ${percent(before)})`
      const step = String(params.step)
      if (step === 'approve') {
        const seen = body.proposed_bps
        if (typeof seen !== 'number' || !Number.isInteger(seen) || seen < 0 || seen > CONTRACT_MAX_BPS) return fail(422, 'validation_error', 'Check the commission.', { proposed_bps: rulesMessage(db.commissionRules) })
        const proposed = v.commission.proposed_bps
        if (v.commission.state !== 'proposed' || proposed == null) return fail(409, 'no_proposal', 'There is no proposed rate waiting.')
        if (proposed !== seen) return fail(409, 'commission_changed', 'The brand changed its proposal since you looked. Review it again.')
        // Proposed before the rules changed: agreeing it would be a new rate they do not allow.
        if (!allowed(proposed, db.commissionRules)) {
          const rule = rulesMessage(db.commissionRules).replace(/^Enter a commission /, '').replace(/\.$/, '')
          return fail(422, 'validation_error', 'Request validation failed', { proposed_bps: `The rules now allow a commission ${rule}, and this proposal is not. Send it back, or set a rate.` })
        }
        agree(v, proposed, null)
        v.history.unshift({ at: iso(), event: 'commission_approved', by: reviewer, note: `${percent(proposed)}${was}` })
      } else if (step === 'send-back') {
        if (v.commission.state !== 'proposed') return fail(409, 'no_proposal', 'There is no proposed rate waiting.')
        const note = String(body.note ?? '').trim()
        if (note.length < REASON_MIN) return fail(422, 'validation_error', 'Write a note to the brand.', { note: `Write at least ${REASON_MIN} characters so the brand knows what to propose.` })
        if (note.length > NOTE_MAX) return fail(422, 'validation_error', 'Shorten the note.', { note: `Keep the note to ${NOTE_MAX} characters.` })
        v.commission = { ...v.commission, state: 'sent_back', note, updated_at: iso() }
        v.history.unshift({ at: iso(), event: 'commission_sent_back', by: reviewer, note })
      } else if (step === 'set') {
        const problem = rateProblem(body.commission_bps, db.commissionRules)
        if (problem) return problem
        const note = typeof body.note === 'string' && body.note.trim() ? body.note.trim() : null
        if (note && note.length > NOTE_MAX) return fail(422, 'validation_error', 'Shorten the note.', { note: `Keep the note to ${NOTE_MAX} characters.` })
        const bps = Number(body.commission_bps)
        agree(v, bps, note)
        v.history.unshift({ at: iso(), event: 'commission_set', by: reviewer, note: `${percent(bps)}${was}${note ? ` · ${note}` : ''}` })
      } else {
        return fail(404, 'not_found', 'Unknown action.')
      }
      return HttpResponse.json(commissionOut(db, v))
    })),

    // `POST /v1/admin/reviews/bulk-approve`: several product reviews, each decided on its own, so one
    // that fails neither undoes nor stops the others. The results are in the order sent.
    http.post(BULK_URL, guarded(async ({ request }, reviewer) => {
      const db = getDb()
      const checked = bulkProblem(await request.json().catch(() => null))
      if ('problem' in checked) return checked.problem
      const results = checked.items.map(({ review_id, version }) => {
        const failed = (code: string, message: string) => ({ review_id, outcome: 'failed', code, message, at: null })
        const p = findProduct(db, review_id)
        if (!p) return findBrand(db, review_id) ? failed('not_a_product_review', 'Only products are approved together') : failed('review_not_found', 'Review not found')
        if (p.status !== 'pending_review') return failed('review_already_decided', `This review is already ${p.status === 'approved' ? 'approved' : 'rejected'}`)
        const inactive = inactiveMessage(p.vendorId)
        if (inactive) return failed('vendor_not_active', inactive)
        if (version !== productVersion(p)) return failed('stale_review', 'This submission changed after you opened it.')
        approveProduct(db, p, reviewer)
        return { review_id, outcome: 'approved', code: null, message: null, at: iso() }
      })
      return HttpResponse.json({ results })
    })),

    // `/v1/admin/outbox*` (services/vendor-api/vendor_api/api/admin_outbox.py).
    http.get(OUTBOX_URL, guarded(({ request }) => {
      const db = getDb()
      deliverDue(db)
      const q = new URL(request.url).searchParams
      const limit = q.has('limit') ? Number(q.get('limit')) : 25
      const offset = q.has('offset') ? Number(q.get('offset')) : 0
      const [status, state, kind, vendor] = [q.get('status'), q.get('state'), q.get('aggregate_type'), q.get('vendor_id')]
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) return fail(422, 'validation_error', 'Check the filters.', { limit: 'Use a page size from 1 to 100.' }, 'query')
      if (!Number.isInteger(offset) || offset < 0 || offset > 100_000) return fail(422, 'validation_error', 'Check the filters.', { offset: 'Use an offset from 0 to 100000.' }, 'query')
      if (status !== null && !['pending', 'sending', 'sent', 'dead'].includes(status)) return fail(422, 'validation_error', 'Check the filters.', { status: 'Use pending, sending, sent or dead.' }, 'query')
      if (state !== null && !['waiting', 'retrying', 'failed', 'delivered'].includes(state)) return fail(422, 'validation_error', 'Check the filters.', { state: 'Use waiting, retrying, failed or delivered.' }, 'query')
      const scope = db.outbox.filter((e) => (kind === null || e.aggregate_type === kind) && (vendor === null || e.vendor_id === vendor))
      const items = scope
        .filter((e) => (status === null || e.status === status) && (state === null || stateOf(e) === state))
        .sort((a, b) => Number(b.status === 'dead') - Number(a.status === 'dead') || Date.parse(b.created_at) - Date.parse(a.created_at) || a.id.localeCompare(b.id))
      const counts = { all: scope.length, waiting: 0, retrying: 0, failed: 0, delivered: 0 }
      for (const e of scope) counts[stateOf(e)] += 1
      return HttpResponse.json({ items: items.slice(offset, offset + limit).map(eventOut), total: items.length, limit, offset, counts })
    })),

    http.post(`${OUTBOX_URL}/retry-dead`, guarded(({ request }) => {
      const db = getDb()
      deliverDue(db)
      const adminId = reviewerFrom(request.headers.get('authorization'), db.now())!.id
      const dead = db.outbox.filter((e) => e.status === 'dead')
      for (const e of dead) retryEvent(e, adminId, db)
      return HttpResponse.json({ retried: dead.length })
    })),

    http.get(`${OUTBOX_URL}/:id`, guarded(({ params }) => {
      const db = getDb()
      deliverDue(db)
      const e = db.outbox.find((x) => x.id === params.id)
      return e ? HttpResponse.json(eventDetail(e)) : fail(404, 'outbox_event_not_found', 'Outbox event not found')
    })),

    http.post(`${OUTBOX_URL}/:id/retry`, guarded(({ params, request }) => {
      const db = getDb()
      deliverDue(db)
      const e = db.outbox.find((x) => x.id === params.id)
      if (!e) return fail(404, 'outbox_event_not_found', 'Outbox event not found')
      if (e.status === 'sending') return fail(409, 'invalid_outbox_status', 'This event is being sent right now.')
      if (e.status === 'sent') return fail(409, 'invalid_outbox_status', 'This event was already delivered.')
      retryEvent(e, reviewerFrom(request.headers.get('authorization'), db.now())!.id, db)
      return HttpResponse.json(eventDetail(e))
    })),
  ]
}
