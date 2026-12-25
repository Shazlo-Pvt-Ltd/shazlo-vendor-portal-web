import { describe, expect, it } from 'vitest'
import { formatMinutes } from './time'

const text = (minutes: number | null) => formatMinutes(minutes).replaceAll('\u00a0', ' ')

describe('formatMinutes', () => {
  it('writes minutes, hours and days the way the Vendors module does', () => {
    expect(text(null)).toBe('—')
    expect(text(40)).toBe('40 m')
    expect(text(320)).toBe('5 h 20 m')
    expect(text(47 * 60 + 5)).toBe('47 h 5 m')
    expect(text(48 * 60)).toBe('2 d 0 h')
    expect(text(75 * 60 + 40)).toBe('3 d 3 h')
  })
})
