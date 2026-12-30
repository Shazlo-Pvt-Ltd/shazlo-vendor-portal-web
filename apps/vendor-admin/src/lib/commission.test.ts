import { describe, expect, it } from 'vitest'
import type * as M from '../api/model'
import { allowedRate, commissionText, formatRate, rangeMessage, rateField, rateText, stepBps, toBps } from './commission'

// What vendor-api seeds in `commission_rules` (#351): 40%, two decimals.
const SEEDED: M.CommissionRules = { max_bps: 4000, decimals: 2 }
const base = { agreed_bps: null, proposed_bps: null, note: null, updated_at: null, rules: SEEDED }

describe('commission rates', () => {
  it('reads basis points as percentages and back', () => {
    expect(formatRate(1200)).toBe('12%')
    expect(formatRate(1250)).toBe('12.5%')
    expect(rateText(1250)).toBe('12.5')
    expect(rateText(null)).toBe('')
    expect(toBps(' 12.5 ')).toBe(1250)
    expect(toBps('8')).toBe(800)
  })

  it('turns every typed rate into basis points exactly, without float drift', () => {
    for (let bps = 0; bps <= 4000; bps++) expect(toBps(rateText(bps))).toBe(bps)
    expect(toBps('12.05')).toBe(1205)
    expect(toBps('0.07')).toBe(7)
  })

  it('accepts 0–40% with up to two decimals under the seeded rules', () => {
    const field = rateField(SEEDED)
    expect(field.safeParse('12').success).toBe(true)
    expect(field.safeParse('12.25').success).toBe(true)
    expect(field.safeParse('40').success).toBe(true)
    expect(field.safeParse('').error?.issues[0]?.message).toBe('Enter the commission, like 12.')
    expect(field.safeParse('12%').error?.issues[0]?.message).toBe('Enter a number, like 12 or 12.5.')
    expect(field.safeParse('12.345').error?.issues[0]?.message).toBe('Enter a number, like 12 or 12.5.')
    expect(field.safeParse('40.5').error?.issues[0]?.message).toBe('Enter a commission from 0% to 40%, with up to 2 decimals.')
  })

  it('follows the rules vendor-api sends: the highest rate and its decimals (#351)', () => {
    const oneDecimal: M.CommissionRules = { max_bps: 3000, decimals: 1 }
    const whole: M.CommissionRules = { max_bps: 2500, decimals: 0 }
    const one = rateField(oneDecimal)
    expect(one.safeParse('12.5').success).toBe(true)
    expect(one.safeParse('30').success).toBe(true)
    for (const bad of ['12.25', '30.5', '31']) expect(one.safeParse(bad).error?.issues[0]?.message).toBe('Enter a commission from 0% to 30%, with up to 1 decimal.')
    const none = rateField(whole)
    expect(none.safeParse('25').success).toBe(true)
    for (const bad of ['12.5', '26']) expect(none.safeParse(bad).error?.issues[0]?.message).toBe('Enter a commission from 0% to 25%, in whole numbers.')
    expect(rangeMessage({ max_bps: 3750, decimals: 1 })).toBe('Enter a commission from 0% to 37.5%, with up to 1 decimal.')
    expect([stepBps(SEEDED), stepBps(oneDecimal), stepBps(whole)]).toEqual([1, 10, 100])
    expect(allowedRate(1225, SEEDED)).toBe(true)
    expect(allowedRate(1225, oneDecimal)).toBe(false)
    expect(allowedRate(-10, oneDecimal)).toBe(false)
  })

  it('says the rate in force, a waiting proposal, or not set', () => {
    expect(commissionText({ ...base, state: 'agreed', agreed_bps: 1200 })).toBe('12%')
    expect(commissionText({ ...base, state: 'proposed', proposed_bps: 1000 })).toBe('10% proposed')
    expect(commissionText({ ...base, state: 'proposed', agreed_bps: 1200, proposed_bps: 1000 })).toBe('12% · 10% proposed')
    expect(commissionText({ ...base, state: 'sent_back', agreed_bps: 1500, proposed_bps: 800 })).toBe('15%')
    expect(commissionText({ ...base, state: 'not_set' })).toBe('Not set')
  })
})
