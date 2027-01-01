/**
 * Build 2's `Me` is the session (`GET /v1/vendor/me`), the commission (`GET /v1/vendor/commission`,
 * its own route in vendor-api) and the setup checklist, which vendor-api does not keep: it is worked
 * out from the store details, the published brand page and the product counts
 * (`GET /v1/vendor/products?status=…&limit=1` totals).
 */
import type { Commission, CommissionRules, CommissionState, Me, StoreDetails } from '../model'
import type { CommissionRulesOut, MeIn } from '../wire'
import { isoOrNull, oneOf } from './common'

/** Live products to aim for on Home's setup list. */
export const LIVE_TARGET = 10

const COMMISSION_STATES = ['not_set', 'proposed', 'sent_back', 'agreed'] as const satisfies readonly CommissionState[]

const bps = (value: unknown): number | null => (Number.isInteger(value) && (value as number) >= 0 ? (value as number) : null)

/**
 * What vendor-api allowed before the rules moved to its database (issue 351): 0-40%, two decimals. Only
 * for an answer that carries no usable rules (an older API, or none yet): vendor-api checks every
 * rate itself, so a stale hint costs a 422, never a wrong rate.
 */
export const FALLBACK_COMMISSION_RULES: CommissionRules = { max_bps: 4000, decimals: 2 }

/** Basis points per step of a rate → decimals of a percent. */
function decimalsOfStep(step: unknown): CommissionRules['decimals'] | null {
  if (step === 1) return 2
  if (step === 10) return 1
  if (step === 100) return 0
  return null
}

/** `rules` of a commission answer, or `GET /v1/public/commission-rules`. Rules that do not make sense are not half-used: the fallback replaces them whole. */
export function commissionRulesFromApi(value: unknown): CommissionRules {
  const r = typeof value === 'object' && value !== null ? (value as Partial<Record<keyof CommissionRulesOut, unknown>>) : {}
  const decimals = decimalsOfStep(r.step_bps)
  const max = r.max_bps
  if (decimals === null || typeof max !== 'number' || !Number.isInteger(max) || max <= 0 || max % 10 ** (2 - decimals) !== 0) return FALLBACK_COMMISSION_RULES
  return { max_bps: max, decimals }
}

/** There is no default rate: anything unreadable is "not set". */
export function commissionFromApi(value: unknown): Commission {
  const c = typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {}
  return {
    state: oneOf(COMMISSION_STATES, c.state) ?? 'not_set',
    agreed_bps: bps(c.agreed_bps),
    proposed_bps: bps(c.proposed_bps),
    note: typeof c.note === 'string' ? c.note : null,
    updated_at: isoOrNull(c.updated_at),
    rules: commissionRulesFromApi(c.rules),
  }
}

/** `pending` vendors can sign in and prepare; `rejected`, `suspended` and anything unknown cannot sell. */
export function vendorStatusFromApi(value: unknown): Me['vendor']['status'] {
  return value === 'approved' || value === 'pending' ? value : 'suspended'
}

export interface MeParts {
  me: MeIn
  /**
   * `GET /v1/vendor/commission`, already read by commissionFromApi (the same read feeds
   * `useCommission`); null when it could not be read (there is no default rate). Never adapted twice:
   * its `rules` are a view model by then.
   */
  commission: Commission | null
  store: StoreDetails | null
  /** A version of the brand page has been approved. */
  brandLive: boolean
  /** Products not archived, and live ones. */
  counts: { all: number; approved: number }
}

export function meFromApi({ me, commission: read, store, brandLive, counts }: MeParts): Me {
  const commission = read ?? commissionFromApi(null)
  const email = typeof me.user?.email === 'string' ? me.user.email : ''
  const contact = store?.contact
  const isContact = contact !== null && contact !== undefined && contact.email.trim().toLowerCase() === email.trim().toLowerCase()
  return {
    vendor: {
      id: String(me.vendor?.id ?? ''),
      brand_name: String(me.vendor?.name ?? ''),
      status: vendorStatusFromApi(me.vendor?.status),
      approved_at: null,
      commission_bps: commission.agreed_bps,
      commission,
    },
    user: { id: String(me.user?.id ?? ''), name: isContact ? contact.name : email, email },
    role: me.user?.role === 'owner' ? 'vendor_owner' : 'vendor_staff',
    setup: {
      // vendor-api lets nobody sign in before the password is set.
      password_set: true,
      brand_page: brandLive,
      first_product: counts.all > 0,
      store_details: store?.complete === true,
      live_products: counts.approved,
      live_target: LIVE_TARGET,
    },
  }
}
