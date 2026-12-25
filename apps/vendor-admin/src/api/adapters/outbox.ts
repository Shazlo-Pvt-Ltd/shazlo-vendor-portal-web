import type * as M from '../model'
import type { components } from '../schema'

// vendor-api's `/v1/admin/outbox*` (services/vendor-api/vendor_api/api/admin_outbox.py) as the
// Publishing page reads it. The server keeps four statuses and an attempt count; the screen has four
// words of its own, and `state=` on the list asks the server for the same four.
type Wire = components['schemas']['OutboxEventOut']
type WireDetail = components['schemas']['OutboxEventDetailOut']
type WireEntry = components['schemas']['LogEntryOut']
type WirePage = components['schemas']['OutboxPageOut']

export const OUTBOX_PAGE_SIZE = 100

const REVIEWER = 'Reviewer'

/** The screen's word for a server status. A status this build does not know is shown as sent. */
export function toOutboxStatus(status: string, attempts: number): M.OutboxEvent['status'] {
  if (status === 'pending') return attempts > 0 ? 'retrying' : 'waiting'
  if (status === 'sending') return 'retrying'
  if (status === 'dead') return 'failed'
  if (status === 'sent') return 'delivered'
  return status
}

export function toOutboxEvent(wire: Wire): M.OutboxEvent {
  const vendor = wire.vendor_name?.trim() ? wire.vendor_name : ''
  const status = toOutboxStatus(wire.status, wire.attempts)
  return {
    id: wire.id,
    event: wire.event_type,
    subject: wire.subject?.trim() ? wire.subject : vendor || 'Untitled',
    vendor: { id: wire.vendor_id, name: vendor || 'Unnamed vendor' },
    status,
    tries: wire.attempts,
    created_at: wire.created_at,
    last_attempt_at: wire.last_attempt_at ?? null,
    // The server keeps a time on every row; only an event still on its way has a next attempt.
    next_attempt_at: status === 'delivered' || status === 'failed' ? null : wire.next_attempt_at,
    last_error: wire.last_error ?? null,
  }
}

// What happened, in a line. The server records an admin's id, never a name.
function historyText({ kind, outcome }: WireEntry): string {
  const sentence = outcome.charAt(0).toUpperCase() + outcome.slice(1)
  if (kind !== 'retry') return sentence
  return /\bby an admin\b/.test(outcome) ? sentence.replace(/\bby an admin\b/, `by ${REVIEWER}`) : `${outcome} (${REVIEWER})`
}

/** One event with its body and its history, newest first as the vendor page lists a history. */
export function toOutboxDetail(wire: WireDetail): M.OutboxDetail {
  return {
    ...toOutboxEvent(wire),
    payload: wire.payload,
    history: (wire.history ?? []).map((entry) => ({ at: entry.created_at, text: historyText(entry) })).reverse(),
  }
}

/** One page of the outbox, plus where it sits in the whole list. */
export type OutboxSlice = M.OutboxPage & { total: number; limit: number; offset: number }

export function toOutboxSlice(wire: WirePage): OutboxSlice {
  return { items: wire.items.map(toOutboxEvent), counts: wire.counts, total: wire.total, limit: wire.limit, offset: wire.offset }
}

/** Pages joined into one list. An event that moved to another page while the list was open is shown once. */
export function joinOutbox(slices: readonly OutboxSlice[]): OutboxSlice {
  const last = slices[slices.length - 1]!
  const items = new Map<string, M.OutboxEvent>()
  for (const slice of slices) for (const item of slice.items) if (!items.has(item.id)) items.set(item.id, item)
  // The counts and total come from the newest request: they describe the outbox now.
  return { ...last, items: [...items.values()], offset: slices[0]!.offset }
}

/**
 * Whether `?event=` can be an event's id at all. It goes into a URL path, where `..` or a slash would
 * ask for another route; anything else the server answers for itself.
 */
export const isEventId = (id: string): boolean => /^[A-Za-z0-9_-]{1,64}$/.test(id)
