import { describe, expect, it } from 'vitest'
import { ApiError, NetworkError } from '../../api/errors'
import { paymentLine } from '../../copy/orders'
import { formatDue } from '../../lib/format'
import { actionFailure, actionsFor, isOrderId, isOverdue, telHref } from './rules'

const api = (status: number, code: string, message = code, fieldErrors = {}) => new ApiError({ status, code, message, fieldErrors })
// The words vendor-api uses (services/core_client.py).
const NOT_SENT = 'We could not reach the store system. Nothing was changed. Try again.'
const UNCONFIRMED = 'We could not confirm this change. It may have been saved: reload to check before trying again.'

describe('what a seller can do in each state', () => {
  it.each([
    ['placed', ['confirm', 'cancel']],
    ['confirmed', ['ship', 'cancel']],
    ['shipped', []],
    ['delivered', []],
    ['cancelled', []],
    ['return_requested', []],
    ['returned', []],
    ['refunded', []],
  ] as const)('%s: %s', (status, actions) => {
    expect(actionsFor(status)).toEqual(actions)
  })
})

describe('what a failed action means', () => {
  it.each([
    ['a dropped connection', new NetworkError('network')],
    ['a timeout', new NetworkError('timeout')],
    ['a server error', api(500, 'internal_error')],
    ['a proxy answering for the server', api(502, 'unknown_error')],
    ['an answer that cannot be read', api(502, 'bad_response')],
    ['Core not answering after it may have taken the command', api(503, 'service_unavailable', UNCONFIRMED)],
    ['anything else', new Error('boom')],
  ])('is unanswered for %s', (_name, error) => {
    expect(actionFailure(error)).toEqual({ kind: 'unanswered' })
  })

  it('can be tried again when Core was never asked', () => {
    expect(actionFailure(api(503, 'service_unavailable', NOT_SENT))).toEqual({ kind: 'retry', message: NOT_SENT, fields: {} })
  })

  it('can be tried again after a refused field, naming it', () => {
    const failure = actionFailure(api(422, 'validation_error', 'Request validation failed', { reason: 'Too long' }))
    expect(failure).toEqual({ kind: 'retry', message: 'Request validation failed', fields: { reason: 'Too long' } })
  })

  it('can be tried again after too many attempts', () => {
    expect(actionFailure(api(429, 'rate_limited')).kind).toBe('retry')
  })

  it('says an unpaid order waits for the customer', () => {
    expect(actionFailure(api(409, 'payment_pending', 'This order has not been paid yet.'))).toEqual({ kind: 'refused', message: 'Waiting for the customer’s payment.' })
  })

  it.each([
    api(409, 'invalid_transition', 'The order can no longer be changed this way. Reload it.'),
    api(409, 'version_conflict', UNCONFIRMED),
    api(404, 'not_found', 'This order was not found.'),
    api(403, 'vendor_not_approved', 'Your store is not approved to do this.'),
  ])("passes on the server's words for $code", (error) => {
    expect(actionFailure(error)).toEqual({ kind: 'refused', message: error.message })
  })
})

describe('the customer’s number as a call link', () => {
  it('keeps the digits and the leading plus', () => {
    expect(telHref('+91 98765-43210')).toBe('tel:+919876543210')
  })

  it.each(['', 'call me', 'javascript:alert(1)', '123', '9'.repeat(40), '98765 43210+1'])('is no link for %j', (value) => {
    expect(telHref(value)).toBeNull()
  })
})

describe('order ids', () => {
  it('takes a uuid only', () => {
    expect(isOrderId('00000000-0000-4000-9000-000000000001')).toBe(true)
    for (const id of ['', 'nope', '..', '00000000-0000-4000-9000-000000000001/confirm']) expect(isOrderId(id)).toBe(false)
  })
})

describe('times', () => {
  const now = Date.parse('2026-11-01T10:00:00+05:30')

  it('is overdue only while new and past the time', () => {
    const past = '2026-11-01T09:59:00+05:30'
    expect(isOverdue({ status: 'placed', confirmation_due_at: past }, now)).toBe(true)
    expect(isOverdue({ status: 'confirmed', confirmation_due_at: past }, now)).toBe(false)
    expect(isOverdue({ status: 'placed', confirmation_due_at: null }, now)).toBe(false)
    expect(isOverdue({ status: 'placed', confirmation_due_at: '2026-11-01T10:01:00+05:30' }, now)).toBe(false)
  })

  it.each([
    ['2026-11-01T18:00:00+05:30', 'today, 18:00'],
    // 19:00 UTC on 1 Nov is already 2 Nov in India.
    ['2026-11-01T19:00:00Z', 'tomorrow, 00:30'],
    ['2026-11-05T09:05:00+05:30', '5 Nov, 09:05'],
    ['2027-01-02T09:05:00+05:30', '2 Jan 2027, 09:05'],
  ])('says %s as "%s", in India', (iso, words) => {
    expect(formatDue(iso, new Date(now))).toBe(words)
  })
})

describe('the payment line', () => {
  it('says nothing about money not yet collected on delivery', () => {
    expect(paymentLine('cod', 'pending')).toBe('Cash on delivery')
    expect(paymentLine('upi_on_delivery', 'pending')).toBe('UPI on delivery')
    expect(paymentLine('cod', 'paid')).toBe('Cash on delivery · Paid')
  })

  it('says whether an online order is paid', () => {
    expect(paymentLine('online', 'pending')).toBe('Online · Not paid yet')
    expect(paymentLine('online', 'paid')).toBe('Online · Paid')
    expect(paymentLine('online', 'failed')).toBe('Online · Payment failed')
  })
})
