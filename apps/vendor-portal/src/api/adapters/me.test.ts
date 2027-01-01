import { describe, expect, it } from 'vitest'
import type { StoreDetails } from '../model'
import type { CommissionOut, MeIn } from '../wire'
import { commissionFromApi, commissionRulesFromApi, FALLBACK_COMMISSION_RULES, LIVE_TARGET, meFromApi, vendorStatusFromApi } from './me'

// vendor-api's real `/v1/vendor/me`: no commission on the vendor (it has its own route).
const me: MeIn = {
  user: { id: 'u-1', email: 'kiran@kalkistudio.in', role: 'owner', last_login_at: null },
  vendor: { id: 'v-1', name: 'Kalki Studio', slug: 'kalki-studio', status: 'approved' },
}

// `GET /v1/vendor/commission`.
const agreed: CommissionOut = { state: 'agreed', agreed_bps: 1200, proposed_bps: null, note: null, updated_at: '2026-11-04T10:00:00Z', rules: { max_bps: 3000, step_bps: 10 } }

const store = { contact: { name: 'Kiran Shah', phone: '9825012345', email: 'Kiran@KalkiStudio.in' }, complete: true } as StoreDetails

describe('meFromApi', () => {
  it('puts the session, the commission, the store details and the product counts together', () => {
    expect(meFromApi({ me, commission: commissionFromApi(agreed), store, brandLive: true, counts: { all: 27, approved: 18 } })).toEqual({
      vendor: {
        id: 'v-1',
        brand_name: 'Kalki Studio',
        status: 'approved',
        approved_at: null,
        commission_bps: 1200,
        commission: { state: 'agreed', agreed_bps: 1200, proposed_bps: null, note: null, updated_at: '2026-11-04T10:00:00Z', rules: { max_bps: 3000, decimals: 1 } },
      },
      user: { id: 'u-1', name: 'Kiran Shah', email: 'kiran@kalkistudio.in' },
      role: 'vendor_owner',
      setup: { password_set: true, brand_page: true, first_product: true, store_details: true, live_products: 18, live_target: LIVE_TARGET },
    })
  })

  it('has no rate while the commission cannot be read: there is no default', () => {
    expect(meFromApi({ me, commission: null, store, brandLive: true, counts: { all: 1, approved: 1 } }).vendor).toMatchObject({
      commission_bps: null,
      commission: { state: 'not_set', agreed_bps: null },
    })
  })

  it('names a staff member by email, since vendor-api keeps no name for them', () => {
    const staff: MeIn = { ...me, user: { ...me.user, email: 'asha@kalkistudio.in', role: 'staff' } }
    const result = meFromApi({ me: staff, commission: commissionFromApi(agreed), store, brandLive: false, counts: { all: 0, approved: 0 } })
    expect(result.user.name).toBe('asha@kalkistudio.in')
    expect(result.role).toBe('vendor_staff')
    expect(result.setup).toMatchObject({ brand_page: false, first_product: false, live_products: 0 })
  })

  it('counts the store details as not done while they cannot be read', () => {
    expect(meFromApi({ me, commission: commissionFromApi(agreed), store: null, brandLive: false, counts: { all: 0, approved: 0 } }).setup.store_details).toBe(false)
  })

  it('treats an unknown role as staff, the least it can do', () => {
    const odd: MeIn = { ...me, user: { ...me.user, role: 'superuser' } }
    expect(meFromApi({ me: odd, commission: commissionFromApi(agreed), store, brandLive: true, counts: { all: 1, approved: 1 } }).role).toBe('vendor_staff')
  })
})

describe('vendorStatusFromApi', () => {
  it('keeps approved and pending, and treats anything else as suspended', () => {
    expect(vendorStatusFromApi('approved')).toBe('approved')
    expect(vendorStatusFromApi('pending')).toBe('pending')
    expect(vendorStatusFromApi('suspended')).toBe('suspended')
    expect(vendorStatusFromApi('on_holiday')).toBe('suspended')
  })
})

describe('commissionFromApi', () => {
  it('has no default rate: a missing commission is "not set"', () => {
    expect(commissionFromApi(undefined)).toEqual({ state: 'not_set', agreed_bps: null, proposed_bps: null, note: null, updated_at: null, rules: FALLBACK_COMMISSION_RULES })
  })

  it('keeps when it last changed', () => {
    expect(commissionFromApi(agreed).updated_at).toBe('2026-11-04T10:00:00Z')
  })

  it('reads an unknown state as not set but keeps an agreed rate it can read', () => {
    expect(commissionFromApi({ state: 'renegotiating', agreed_bps: 1000, proposed_bps: 'x', note: 5, updated_at: 7 } as never)).toEqual({
      state: 'not_set',
      agreed_bps: 1000,
      proposed_bps: null,
      note: null,
      updated_at: null,
      rules: FALLBACK_COMMISSION_RULES,
    })
  })

  it('keeps the note of a sent-back proposal', () => {
    expect(commissionFromApi({ state: 'sent_back', agreed_bps: null, proposed_bps: 800, note: 'We can do 10%.', updated_at: null })).toMatchObject({ state: 'sent_back', proposed_bps: 800, note: 'We can do 10%.' })
  })
})

describe('commissionRulesFromApi (issue 351)', () => {
  it.each([
    [{ max_bps: 4000, step_bps: 1 }, { max_bps: 4000, decimals: 2 }],
    [{ max_bps: 3000, step_bps: 10 }, { max_bps: 3000, decimals: 1 }],
    [{ max_bps: 2500, step_bps: 100 }, { max_bps: 2500, decimals: 0 }],
    [{ max_bps: 3750, step_bps: 10 }, { max_bps: 3750, decimals: 1 }],
  ] as const)('reads %j as %j', (wire, rules) => {
    expect(commissionRulesFromApi(wire)).toEqual(rules)
  })

  it('falls back to 0-40% with two decimals only when an answer has no rules (an older API)', () => {
    expect(FALLBACK_COMMISSION_RULES).toEqual({ max_bps: 4000, decimals: 2 })
    expect(commissionRulesFromApi(undefined)).toBe(FALLBACK_COMMISSION_RULES)
    expect(commissionRulesFromApi(null)).toBe(FALLBACK_COMMISSION_RULES)
    expect(commissionFromApi({ state: 'agreed', agreed_bps: 1200, proposed_bps: null, note: null, updated_at: null }).rules).toBe(FALLBACK_COMMISSION_RULES)
  })

  it.each([
    { max_bps: 4000, step_bps: 5 },
    { max_bps: 4000 },
    { step_bps: 10 },
    { max_bps: 0, step_bps: 1 },
    { max_bps: -100, step_bps: 1 },
    { max_bps: 12.5, step_bps: 1 },
    { max_bps: '4000', step_bps: 1 },
    { max_bps: 3755, step_bps: 10 },
  ])('never half-uses rules that make no sense: %j', (wire) => {
    expect(commissionRulesFromApi(wire)).toBe(FALLBACK_COMMISSION_RULES)
  })

  it('keeps a stored rate the rules no longer allow, as it is', () => {
    const c = commissionFromApi({ state: 'agreed', agreed_bps: 3725, proposed_bps: null, note: null, updated_at: null, rules: { max_bps: 3000, step_bps: 100 } })
    expect(c).toMatchObject({ agreed_bps: 3725, rules: { max_bps: 3000, decimals: 0 } })
  })
})
