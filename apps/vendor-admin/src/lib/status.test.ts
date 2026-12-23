import { describe, expect, it } from 'vitest'
import { decisionPill, decisionPillOf, isOutboxStatus, OUTBOX_STATUSES, outboxPill, outboxPillOf, vendorPill, vendorPillOf } from './status'

// Shazlo One's home links to /vendors/publishing?status=<one of these>.
describe('outbox statuses in a link', () => {
  it('are the four the outbox has, each with a pill', () => {
    expect(OUTBOX_STATUSES).toEqual(['waiting', 'retrying', 'failed', 'delivered'])
    for (const status of OUTBOX_STATUSES) expect(outboxPill[status]).toBeDefined()
  })

  it('accepts exactly those, as written', () => {
    for (const status of OUTBOX_STATUSES) expect(isOutboxStatus(status)).toBe(true)
    for (const other of [null, '', 'all', 'Failed', 'FAILED', ' failed', 'failed ', 'pending', 'retry', 'delivered,failed', '__proto__', 'toString']) {
      expect(isOutboxStatus(other)).toBe(false)
    }
  })
})

// A state vendor-api added before this module knew it is shown as sent, never a crash (api/breakIt.test.tsx).
describe('pills for states the module does not know', () => {
  const lookups = [
    { name: 'vendor', table: vendorPill, of: vendorPillOf },
    { name: 'outbox', table: outboxPill, of: outboxPillOf },
    { name: 'decision', table: decisionPill, of: decisionPillOf },
  ] as const

  it.each(lookups)('$name: a known state keeps its own pill', ({ table, of }) => {
    for (const [state, pill] of Object.entries(table)) expect(of(state)).toEqual(pill)
  })

  it.each(lookups)('$name: anything else is a neutral pill with the value as sent', ({ of }) => {
    for (const other of ['on_hold', 'Approved', '', '__proto__', 'toString', 'constructor', 'hasOwnProperty']) expect(of(other)).toEqual({ status: 'draft', label: other })
  })
})
