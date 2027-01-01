import { z } from 'zod'
import type * as M from '../api/model'
import { commissionCopy, rateErrors } from '../copy/vendors'

type Commission = M.Commission
type Rules = M.CommissionRules

// The API counts commission in basis points; people read and type percentages ("12", "12.5"). What a
// rate may be (the highest rate and its decimals) is Shazlo's to set in vendor-api's database (#351):
// it arrives with every commission as `rules`.

export function formatRate(bps: number): string {
  return `${(bps / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 })}%`
}

// "12.5" for 1250: what the rate field starts with.
export function rateText(bps: number | null | undefined): string {
  return bps == null ? '' : String(bps / 100)
}

// "12.5" → 1250, from the digits (no float in between). Only for text `rateField` accepted.
export function toBps(text: string): number {
  const [whole = '0', part = ''] = text.trim().split('.')
  return Number(whole) * 100 + Number(part.padEnd(2, '0'))
}

// Basis points per step of an allowed rate: 1 for two decimals of a percent, 10 for one, 100 for none.
export function stepBps(rules: Rules): number {
  return 10 ** (2 - rules.decimals)
}

// Whether the rules allow a rate (in basis points) as a new one.
export function allowedRate(bps: number, rules: Rules): boolean {
  return Number.isInteger(bps) && bps >= 0 && bps <= rules.max_bps && bps % stepBps(rules) === 0
}

// "Enter a commission from 0% to 40%, with up to 2 decimals."
export function rangeMessage(rules: Rules): string {
  return rateErrors.range(formatRate(rules.max_bps), rules.decimals)
}

// A typed rate: required, a number with up to two decimals (the finest the rules can allow), then
// within the rules: up to the highest rate, with no more decimals than they allow.
export function rateField(rules: Rules) {
  return z
    .string()
    .trim()
    .min(1, rateErrors.required)
    .regex(/^\d{1,3}(\.\d{1,2})?$/, rateErrors.number)
    .refine((v) => allowedRate(toBps(v), rules), rangeMessage(rules))
}

// A proposal waits for Shazlo: the list shows it as a pill, not as the rate in force.
export const waitingProposal = (c: Commission): number | null => (c.state === 'proposed' && c.proposed_bps != null ? c.proposed_bps : null)

// One line for exports: "12%", "10% proposed", "12% · 10% proposed" or "Not set".
export function commissionText(c: Commission): string {
  const proposed = waitingProposal(c)
  const agreed = c.agreed_bps == null ? null : formatRate(c.agreed_bps)
  if (proposed != null) return agreed ? commissionCopy.agreedAndProposed(agreed, formatRate(proposed)) : commissionCopy.proposed(formatRate(proposed))
  return agreed ?? commissionCopy.notSet
}
