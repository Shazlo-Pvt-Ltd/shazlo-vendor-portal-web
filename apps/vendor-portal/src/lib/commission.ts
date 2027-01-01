import type { Schemas } from '../api/model'
import { catalogCopy } from '../copy/catalog'
import { payout } from './format'

// Commission is agreed per brand (spec §6): there is no default rate anywhere. Rates travel as
// basis points (1200 = 12%); sellers type and read percentages. What a new rate may be (the highest
// rate and its decimals) is Shazlo's to set in vendor-api's database (issue 351): it arrives as `rules`.

export type Commission = Schemas['Commission']
export type CommissionRules = Schemas['CommissionRules']

// Basis points per step of an allowed rate: 1 for two decimals of a percent, 10 for one, 100 for none.
export function stepBps(rules: CommissionRules): number {
  return 10 ** (2 - rules.decimals)
}

// "Enter a rate from 0% to 40%, with up to 2 decimals.": what the rules allow, as the field's error.
export function rangeMessage(rules: CommissionRules): string {
  return catalogCopy.errors.commission.range(formatBps(rules.max_bps), rules.decimals)
}

// Null when the rate is a whole number of basis points the rules allow, else the message.
export function checkCommissionBps(bps: unknown, rules: CommissionRules): string | null {
  const ok = typeof bps === 'number' && Number.isInteger(bps) && bps >= 0 && bps <= rules.max_bps && bps % stepBps(rules) === 0
  return ok ? null : rangeMessage(rules)
}

// 1200 → "12%", 1250 → "12.5%", 1225 → "12.25%".
export function formatBps(bps: number): string {
  return `${Number((bps / 100).toFixed(2))}%`
}

// What a seller types ("12", "12.5", "12.5 %") → basis points, from the digits (no float in
// between); null when it is not a percentage with at most two decimals, the finest the rules can
// allow. The rules themselves (range and decimals) are checked separately (checkCommissionBps).
export function parsePercent(text: string): number | null {
  const clean = text.replace(/[%\s]/g, '')
  const parts = /^(\d{1,3})(?:\.(\d{1,2}))?$/.exec(clean)
  if (!parts) return null
  return Number(parts[1]) * 100 + Number((parts[2] ?? '').padEnd(2, '0'))
}

// The rate in force, or null while none is agreed (whatever is proposed).
export function agreedBps(commission: Commission | null | undefined): number | null {
  return commission?.agreed_bps ?? null
}

// "You receive ₹X after Y% commission (₹Z)": null until there is both a price and an agreed rate.
export function sellerReceives(pricePaise: number | null | undefined, commission: Commission | null | undefined): { bps: number; commission: number; receive: number } | null {
  const bps = agreedBps(commission)
  if (bps === null || !pricePaise) return null
  return { bps, ...payout(pricePaise, bps) }
}
