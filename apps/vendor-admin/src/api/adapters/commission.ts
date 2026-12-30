import type { components } from '../schema'
import type * as M from '../model'

type CommissionOut = components['schemas']['CommissionOut']

const STATES: readonly M.CommissionState[] = ['not_set', 'proposed', 'sent_back', 'agreed']

// The widest rate vendor-api stores: 4000 (40%), the publishing contract's cap. Today's rules (below)
// may be narrower, but a rate agreed under older rules stays in force and is shown as it is. Anything
// else is a fault in the answer: show no rate rather than a wrong one.
const STORED_MAX_BPS = 4000
const rate = (bps: number | null | undefined): number | null => (typeof bps === 'number' && Number.isInteger(bps) && bps >= 0 && bps <= STORED_MAX_BPS ? bps : null)

/**
 * What vendor-api allowed before the rules moved to its database (#351): 0–40%, two decimals. Only for
 * an answer that carries no usable rules (an older API): vendor-api checks every rate itself, so a
 * stale rule costs a 422, never a wrong rate.
 */
export const FALLBACK_COMMISSION_RULES: M.CommissionRules = { max_bps: 4000, decimals: 2 }

function decimalsOfStep(step: unknown): M.CommissionRules['decimals'] | null {
  if (step === 1) return 2
  if (step === 10) return 1
  if (step === 100) return 0
  return null
}

/** `rules` of a commission answer. Rules that make no sense are not half-used: the fallback replaces them whole. */
export function toCommissionRules(wire: Partial<Record<'max_bps' | 'step_bps', unknown>> | null | undefined): M.CommissionRules {
  const decimals = decimalsOfStep(wire?.step_bps)
  const max = wire?.max_bps
  if (decimals === null || typeof max !== 'number' || !Number.isInteger(max) || max <= 0 || max % 10 ** (2 - decimals) !== 0) return FALLBACK_COMMISSION_RULES
  return { max_bps: max, decimals }
}

/**
 * vendor-api's `CommissionOut` as the screens read it. `state` is a plain string on the wire, so an
 * unknown one reads as `not_set` (no rate is better than a guess); a blank note is no note.
 */
export function toCommission(wire: CommissionOut): M.Commission {
  const state = STATES.find((s) => s === wire.state) ?? 'not_set'
  const note = wire.note?.trim()
  return {
    state,
    agreed_bps: rate(wire.agreed_bps),
    proposed_bps: rate(wire.proposed_bps),
    note: note ? note : null,
    updated_at: wire.updated_at ?? null,
    // Optional on purpose: an older vendor-api sends none.
    rules: toCommissionRules((wire as Partial<CommissionOut>).rules),
  }
}

/** The vendor as the screens hold it, with its commission replaced by a newer answer (`commission_bps` is the agreed rate). */
export function withCommission<V extends { commission: M.Commission; commission_bps: number | null }>(vendor: V, commission: M.Commission): V {
  return { ...vendor, commission, commission_bps: commission.agreed_bps }
}
