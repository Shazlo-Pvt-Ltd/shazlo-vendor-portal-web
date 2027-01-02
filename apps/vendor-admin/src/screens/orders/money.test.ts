import { describe, expect, it } from 'vitest'
import { rupeeText, toPaise } from './money'

describe('rupees to paise', () => {
  it.each([
    ['1050', 105_000],
    [' 499.50 ', 49_950],
    ['0.01', 1],
    ['0', 0],
    // 1.005 * 100 style traps: two decimals round to the paisa meant.
    ['8.20', 820],
    ['1234567890.99', 123_456_789_099],
  ])('reads %j', (typed, paise) => {
    expect(toPaise(typed)).toBe(paise)
  })

  it.each(['', '  ', '-5', '+5', '1e3', '1,050', '10.505', '.5', '5.', '₹5', 'NaN', 'Infinity', '12345678901', '５'])('refuses %j', (typed) => {
    expect(toPaise(typed)).toBeNull()
  })

  it('writes an amount the way it reads it back', () => {
    for (const paise of [1, 49_950, 105_000, 820]) expect(toPaise(rupeeText(paise))).toBe(paise)
    expect(rupeeText(105_000)).toBe('1050')
    expect(rupeeText(49_950)).toBe('499.50')
  })
})
