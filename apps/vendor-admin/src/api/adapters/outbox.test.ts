import { describe, expect, it } from 'vitest'
import type { components } from '../schema'
import { isEventId, joinOutbox, toOutboxDetail, toOutboxEvent, toOutboxSlice, toOutboxStatus } from './outbox'

type Wire = components['schemas']['OutboxEventOut']
type WireDetail = components['schemas']['OutboxEventDetailOut']
type WirePage = components['schemas']['OutboxPageOut']

const wire = (over: Partial<Wire> = {}): Wire => ({
  id: 'e1',
  vendor_id: 'v1',
  vendor_name: 'Kalki Studio',
  subject: 'Handloom Shirt',
  aggregate_type: 'product',
  aggregate_id: 'p1',
  event_type: 'product.published',
  version: 1,
  status: 'pending',
  attempts: 0,
  next_attempt_at: '2026-11-01T10:01:00Z',
  locked_at: null,
  last_error: null,
  last_attempt_at: null,
  created_at: '2026-11-01T10:00:00Z',
  sent_at: null,
  ...over,
})
const detail = (over: Partial<WireDetail> = {}): WireDetail => ({ ...wire(), payload: { title: 'Handloom Shirt' }, history: [], ...over })
const page = (ids: string[], over: Partial<WirePage> = {}): WirePage => ({
  items: ids.map((id) => wire({ id })),
  total: ids.length,
  limit: 100,
  offset: 0,
  counts: { all: ids.length, waiting: ids.length, retrying: 0, failed: 0, delivered: 0 },
  ...over,
})

describe('toOutboxStatus', () => {
  it.each([
    ['pending', 0, 'waiting'],
    ['pending', 1, 'retrying'],
    ['pending', 7, 'retrying'],
    ['sending', 0, 'retrying'],
    ['sending', 3, 'retrying'],
    ['dead', 8, 'failed'],
    ['sent', 1, 'delivered'],
  ])('%s after %i tries is %s', (status, tries, shown) => {
    expect(toOutboxStatus(status, tries)).toBe(shown)
  })

  it('keeps a status it does not know as it was sent', () => {
    expect(toOutboxStatus('on_hold', 1)).toBe('on_hold')
    expect(toOutboxStatus('toString', 0)).toBe('toString')
  })
})

describe('toOutboxEvent', () => {
  it('names the event as the screen reads it', () => {
    expect(toOutboxEvent(wire({ attempts: 2, last_error: 'HTTP 503', last_attempt_at: '2026-11-01T10:00:30Z' }))).toEqual({
      id: 'e1',
      event: 'product.published',
      subject: 'Handloom Shirt',
      vendor: { id: 'v1', name: 'Kalki Studio' },
      status: 'retrying',
      tries: 2,
      created_at: '2026-11-01T10:00:00Z',
      last_attempt_at: '2026-11-01T10:00:30Z',
      next_attempt_at: '2026-11-01T10:01:00Z',
      last_error: 'HTTP 503',
    })
  })

  it.each(['product.published', 'product.unpublished', 'brand_profile.published', 'brand_profile.unpublished', 'vendor.status_changed', 'order.created'])('shows %s as it is', (type) => {
    expect(toOutboxEvent(wire({ event_type: type })).event).toBe(type)
  })

  it('has no next attempt once delivered or failed', () => {
    expect(toOutboxEvent(wire({ status: 'sent' })).next_attempt_at).toBeNull()
    expect(toOutboxEvent(wire({ status: 'dead' })).next_attempt_at).toBeNull()
  })

  it('never shows an empty name', () => {
    expect(toOutboxEvent(wire({ subject: ' ', vendor_name: 'Kalki Studio' })).subject).toBe('Kalki Studio')
    const nothing = toOutboxEvent(wire({ subject: '', vendor_name: '' }))
    expect([nothing.subject, nothing.vendor.name]).toEqual(['Untitled', 'Unnamed vendor'])
  })
})

describe('toOutboxDetail', () => {
  it('leaves the payload behind and words the history, newest first, naming admins only as Reviewer', () => {
    const shown = toOutboxDetail(
      detail({
        payload: { only_in_the_payload: 'not for screens' },
        history: [
          { created_at: '2026-11-01T10:00:00Z', kind: 'attempt', outcome: 'failed for good: HTTP 422', actor_id: null },
          { created_at: '2026-11-02T10:00:00Z', kind: 'retry', outcome: 'put back by an admin', actor_id: 'aaaa' },
          { created_at: '2026-11-03T10:00:00Z', kind: 'retry', outcome: 'brought forward by an admin', actor_id: 'aaaa' },
          { created_at: '2026-11-04T10:00:00Z', kind: 'retry', outcome: 'something newer', actor_id: 'aaaa' },
        ],
      }),
    )
    // No screen shows or copies a payload (#443), so the view model never carries one.
    expect(shown).not.toHaveProperty('payload')
    expect(JSON.stringify(shown)).not.toMatch(/only_in_the_payload|not for screens/)
    expect(shown.history.map((h) => h.text)).toEqual(['something newer (Reviewer)', 'Brought forward by Reviewer', 'Put back by Reviewer', 'Failed for good: HTTP 422'])
    expect(shown.history[3]!.at).toBe('2026-11-01T10:00:00Z')
    expect(JSON.stringify(shown.history)).not.toContain('aaaa')
  })

  it('copes with a detail that has no history', () => {
    expect(toOutboxDetail(detail({ history: undefined as never })).history).toEqual([])
  })
})

describe('pages', () => {
  it('reads the counts and where the page sits', () => {
    const slice = toOutboxSlice(page(['a', 'b'], { total: 250, offset: 100 }))
    expect([slice.total, slice.limit, slice.offset, slice.counts.all]).toEqual([250, 100, 100, 2])
  })

  it('joins pages, showing an event that moved once, with the newest counts', () => {
    const first = toOutboxSlice(page(['a', 'b'], { total: 3 }))
    const second = toOutboxSlice(page(['b', 'c'], { total: 4, offset: 2, counts: { all: 4, waiting: 4, retrying: 0, failed: 0, delivered: 0 } }))
    const joined = joinOutbox([first, second])
    expect(joined.items.map((e) => e.id)).toEqual(['a', 'b', 'c'])
    expect([joined.total, joined.counts.all]).toEqual([4, 4])
  })
})

describe('isEventId', () => {
  it.each(['evt_0001', 'd2c8a7b1-3e5f-4092-8b4c-6f9e1d8b2c35'])('accepts %s', (id) => expect(isEventId(id)).toBe(true))
  it.each(['', '..', '.', 'a/b', '%2e%2e', 'x y', 'a?b', 'a'.repeat(65)])('refuses %j', (id) => expect(isEventId(id)).toBe(false))
})
