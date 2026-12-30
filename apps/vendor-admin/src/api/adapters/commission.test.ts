import { describe, expect, it } from 'vitest'
import type { components } from '../schema'
import { FALLBACK_COMMISSION_RULES, toCommission, toCommissionRules, withCommission } from './commission'

type Out = components['schemas']['CommissionOut']
const out = (over: Partial<Out>): Out => ({ state: 'not_set', agreed_bps: null, proposed_bps: null, note: null, updated_at: null, rules: { max_bps: 4000, step_bps: 1 }, ...over })
// The seeded rules (#351) as the screens read them.
const SEEDED = { max_bps: 4000, decimals: 2 }
const AT = '2026-11-20T10:00:00Z'

describe('toCommission', () => {
  it('not_set: no rates, no note, no date', () => {
    expect(toCommission(out({}))).toEqual({ state: 'not_set', agreed_bps: null, proposed_bps: null, note: null, updated_at: null, rules: SEEDED })
  })

  it('proposed: the proposal waits and the agreed rate stays in force', () => {
    expect(toCommission(out({ state: 'proposed', agreed_bps: 1200, proposed_bps: 1000, updated_at: AT }))).toEqual({ state: 'proposed', agreed_bps: 1200, proposed_bps: 1000, note: null, updated_at: AT, rules: SEEDED })
  })

  it('sent_back: keeps Shazlo’s note and the rejected proposal', () => {
    const c = toCommission(out({ state: 'sent_back', agreed_bps: 1500, proposed_bps: 800, note: 'We can do 12% with Shazlo delivery.', updated_at: AT }))
    expect(c).toMatchObject({ state: 'sent_back', agreed_bps: 1500, proposed_bps: 800, note: 'We can do 12% with Shazlo delivery.' })
  })

  it('agreed: the rate in force, no proposal', () => {
    expect(toCommission(out({ state: 'agreed', agreed_bps: 1250, note: 'Agreed on the call.', updated_at: AT }))).toEqual({ state: 'agreed', agreed_bps: 1250, proposed_bps: null, note: 'Agreed on the call.', updated_at: AT, rules: SEEDED })
  })

  it('takes the ends of what vendor-api stores: 0% is a rate, 100% the most', () => {
    expect(toCommission(out({ state: 'agreed', agreed_bps: 0 })).agreed_bps).toBe(0)
    expect(toCommission(out({ state: 'agreed', agreed_bps: 4000 })).agreed_bps).toBe(4000)
    expect(toCommission(out({ state: 'agreed', agreed_bps: 10_000 })).agreed_bps).toBe(10_000)
  })

  it('keeps a stored rate today’s rules no longer allow: it is still the rate in force (#351)', () => {
    const c = toCommission(out({ state: 'agreed', agreed_bps: 3725, rules: { max_bps: 3000, step_bps: 100 } }))
    expect(c).toMatchObject({ agreed_bps: 3725, rules: { max_bps: 3000, decimals: 0 } })
  })

  it('shows no rate rather than a wrong one (outside what vendor-api stores, or not whole)', () => {
    for (const bad of [-1, 10_001, 12.5, Number.NaN]) expect(toCommission(out({ state: 'agreed', agreed_bps: bad })).agreed_bps, String(bad)).toBeNull()
  })

  it('reads a state it does not know as not_set, and a blank note as none', () => {
    expect(toCommission(out({ state: 'paused' })).state).toBe('not_set')
    expect(toCommission(out({ state: 'agreed', agreed_bps: 1000, note: '   ' })).note).toBeNull()
  })
})

describe('toCommissionRules (#351)', () => {
  it.each([
    [{ max_bps: 4000, step_bps: 1 }, { max_bps: 4000, decimals: 2 }],
    [{ max_bps: 3000, step_bps: 10 }, { max_bps: 3000, decimals: 1 }],
    [{ max_bps: 2500, step_bps: 100 }, { max_bps: 2500, decimals: 0 }],
  ] as const)('reads %j as %j', (wire, rules) => {
    expect(toCommissionRules(wire)).toEqual(rules)
  })

  it('falls back to 0–40% with two decimals only when an answer has no rules (an older API)', () => {
    expect(FALLBACK_COMMISSION_RULES).toEqual({ max_bps: 4000, decimals: 2 })
    expect(toCommissionRules(undefined)).toBe(FALLBACK_COMMISSION_RULES)
    const { rules: _gone, ...older } = out({ state: 'agreed', agreed_bps: 1200 })
    expect(toCommission(older as Out).rules).toBe(FALLBACK_COMMISSION_RULES)
  })

  it.each([{ max_bps: 4000, step_bps: 5 }, { max_bps: 0, step_bps: 1 }, { max_bps: 3755, step_bps: 10 }, { max_bps: '4000', step_bps: 1 }, { step_bps: 10 }])(
    'never half-uses rules that make no sense: %j',
    (wire) => {
      expect(toCommissionRules(wire)).toBe(FALLBACK_COMMISSION_RULES)
    },
  )
})

describe('withCommission', () => {
  it('replaces only the commission and the agreed rate of the vendor', () => {
    const vendor = { id: 'v1', brand_name: 'Kalki', history: [1], commission: toCommission(out({ state: 'proposed', agreed_bps: 1200, proposed_bps: 1000 })), commission_bps: 1200 as number | null }
    const next = withCommission(vendor, toCommission(out({ state: 'agreed', agreed_bps: 1000 })))
    expect(next).toMatchObject({ id: 'v1', brand_name: 'Kalki', history: [1], commission_bps: 1000, commission: { state: 'agreed', agreed_bps: 1000, proposed_bps: null } })
    expect(vendor.commission_bps).toBe(1200)
  })
})
