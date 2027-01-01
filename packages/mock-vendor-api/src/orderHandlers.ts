import { http, HttpResponse, type HttpResponseResolver } from 'msw'
import type { MockVendorApi } from './db'
import type { OrderRecord, OrderRefund, OrderStatus } from './orders'

const ORDERS_URL = '*/v1/admin/orders'
const ORDER_URL = '*/v1/admin/orders/:id'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const STATUSES: OrderStatus[] = ['placed', 'confirmed', 'shipped', 'delivered', 'cancelled', 'return_requested', 'returned', 'refunded']
const REFUNDABLE: OrderStatus[] = ['delivered', 'returned', 'cancelled']

type Fail = (status: number, code: string, message: string, fields?: Record<string, string>, where?: 'body' | 'query') => Response
type Info = Parameters<HttpResponseResolver>[0]
type Guard = (resolver: (info: Info) => ReturnType<HttpResponseResolver>) => HttpResponseResolver

export function createOrderHandlers(getDb: () => MockVendorApi, guarded: Guard, fail: Fail) {
  const iso = () => getDb().now().toISOString()
  const notFound = () => fail(404, 'not_found', 'This order was not found.')
  const changed = () => fail(409, 'invalid_transition', 'The order can no longer be changed this way. Reload it.')
  const vendorName = (o: OrderRecord) => getDb().vendors.find((v) => v.id === o.vendor_id)!.brand_name

  const summary = (o: OrderRecord) => ({
    id: o.id,
    number: o.number,
    vendor_id: o.vendor_id,
    vendor_name: vendorName(o),
    status: o.status,
    payment_method: o.payment_method,
    payment_status: o.payment_status,
    total_paise: o.total_paise,
    placed_at: o.placed_at,
    confirmation_due_at: o.confirmation_due_at,
  })

  function standing(o: OrderRecord) {
    const refund = o.refunds.find((r) => r.state === 'accepted') ?? o.refunds[0]
    if (!refund) return null
    const { key, state, amount_paise, reason, requested_at } = refund
    return { state, amount_paise, reason, idempotency_key: state === 'unconfirmed' ? key : null, requested_at }
  }

  const detail = (o: OrderRecord) => ({
    ...summary(o),
    subtotal_paise: o.subtotal_paise,
    delivery_fee_paise: o.delivery_fee_paise,
    commission_bps: o.commission_bps,
    commission_paise: o.commission_paise,
    vendor_net_paise: o.vendor_net_paise,
    items: o.items,
    confirmed_at: o.confirmed_at,
    shipped_at: o.shipped_at,
    delivered_at: o.delivered_at,
    cancelled_at: o.cancelled_at,
    cancel_reason: o.cancel_reason,
    courier_name: o.courier_name,
    tracking_ref: o.tracking_ref,
    refund: standing(o),
    version: o.version,
  })

  const state = (o: OrderRecord) => ({ id: o.id, status: o.status, payment_status: o.payment_status, version: o.version })

  const find = (id: unknown) => getDb().orders.find((o) => o.id === id)
  // The id on the path is a UUID, or the request is a 422 before anything is looked up.
  const badId = (id: unknown) => (UUID.test(String(id)) ? null : fail(422, 'validation_error', 'Request validation failed', { order_id: 'Input should be a valid UUID' }))

  function move(o: OrderRecord, status: OrderStatus, reason: string | null = null) {
    o.status = status
    o.version += 1
    o.history.push({ status, at: iso(), reason })
  }

  // The request body as vendor-api's models read it: these keys only, trimmed words of a bounded length.
  async function read(request: Request, fields: Record<string, { max: number; optional?: boolean } | 'amount'>): Promise<{ body: Record<string, string | number> } | { problem: Response }> {
    const raw = ((await request.json().catch(() => null)) ?? null) as Record<string, unknown> | null
    const invalid = (field: string, message: string) => ({ problem: fail(422, 'validation_error', 'Request validation failed', { [field]: message }) })
    if (raw === null || typeof raw !== 'object') return invalid('', 'Field required')
    for (const key of Object.keys(raw)) if (!(key in fields)) return invalid(key, 'Extra inputs are not permitted')
    const body: Record<string, string | number> = {}
    for (const [name, rule] of Object.entries(fields)) {
      const value = raw[name]
      if (rule === 'amount') {
        if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 1_000_000_000_000) return invalid(name, 'Input should be a whole number of paise')
        body[name] = value
        continue
      }
      if (value === undefined || value === null) {
        if (rule.optional) continue
        return invalid(name, 'Field required')
      }
      const words = typeof value === 'string' ? value.trim() : ''
      if (!words || words.length > rule.max) return invalid(name, `Use 1 to ${rule.max} characters`)
      body[name] = words
    }
    return { body }
  }

  function action(name: string, fields: Parameters<typeof read>[1], apply: (o: OrderRecord, body: Record<string, string | number>) => Response | void) {
    return http.post(`${ORDER_URL}/${name}`, guarded(async ({ params, request }) => {
      const bad = badId(params.id)
      if (bad) return bad
      const parsed = await read(request, fields)
      if ('problem' in parsed) return parsed.problem
      const o = find(params.id)
      if (!o) return notFound()
      return apply(o, parsed.body) ?? HttpResponse.json(state(o))
    }))
  }

  return [
    http.get(ORDERS_URL, guarded(({ request }) => {
      const query = new URL(request.url).searchParams
      const status = query.get('status')
      const limit = Number(query.get('limit') ?? 25)
      const offset = Number(query.get('offset') ?? 0)
      if (status !== null && !STATUSES.includes(status as OrderStatus)) return fail(422, 'validation_error', 'Check the filters.', { status: 'Use an order status.' }, 'query')
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) return fail(422, 'validation_error', 'Check the filters.', { limit: 'Use a limit from 1 to 100.' }, 'query')
      if (!Number.isInteger(offset) || offset < 0 || offset > 100_000) return fail(422, 'validation_error', 'Check the filters.', { offset: 'Use an offset from 0 to 100000.' }, 'query')
      const items = getDb()
        .orders.filter((o) => status === null || o.status === status)
        .sort((a, b) => Date.parse(b.placed_at) - Date.parse(a.placed_at) || a.id.localeCompare(b.id))
      return HttpResponse.json({ items: items.slice(offset, offset + limit).map(summary), total: items.length, limit, offset })
    })),

    http.get(ORDER_URL, guarded(({ params }) => {
      const bad = badId(params.id)
      if (bad) return bad
      const o = find(params.id)
      return o ? HttpResponse.json(detail(o)) : notFound()
    })),

    http.get(`${ORDER_URL}/events`, guarded(({ params }) => {
      const bad = badId(params.id)
      if (bad) return bad
      const o = find(params.id)
      return o ? HttpResponse.json({ events: o.history }) : notFound()
    })),

    action('deliver', { note: { max: 1000, optional: true } }, (o) => {
      if (o.status === 'delivered') return
      if (o.status !== 'shipped') return changed()
      move(o, 'delivered')
      o.delivered_at = iso()
    }),

    action('cancel', { reason: { max: 1000 } }, (o, body) => {
      if (o.status === 'cancelled') return
      if (o.status !== 'placed' && o.status !== 'confirmed') return changed()
      move(o, 'cancelled', String(body.reason))
      o.cancelled_at = iso()
      o.cancel_reason = String(body.reason)
    }),

    action('delivery', { courier_name: { max: 100 }, tracking_ref: { max: 100 } }, (o, body) => {
      if (o.status !== 'confirmed' && o.status !== 'shipped') return changed()
      o.courier_name = String(body.courier_name)
      o.tracking_ref = String(body.tracking_ref)
    }),

    action('payment-collected', { amount_paise: 'amount', reference: { max: 200 } }, (o, body) => {
      if (o.status !== 'delivered' || o.payment_status !== 'pending' || o.payment_method === 'online') return changed()
      if (body.amount_paise !== o.total_paise) return fail(422, 'validation_error', 'Request validation failed', { amount_paise: 'Record the order’s total.' })
      o.payment_status = 'paid'
      o.version += 1
    }),

    http.post(`${ORDER_URL}/refund`, guarded(async ({ params, request }) => {
      const bad = badId(params.id)
      if (bad) return bad
      const key = request.headers.get('idempotency-key') ?? ''
      if (!UUID.test(key)) return fail(422, 'validation_error', 'Request validation failed', { 'Idempotency-Key': 'Input should be a valid UUID' })
      const parsed = await read(request, { amount_paise: 'amount', reason: { max: 1000 } })
      if ('problem' in parsed) return parsed.problem
      const o = find(params.id)
      if (!o) return notFound()
      const asked = { amount_paise: Number(parsed.body.amount_paise), reason: String(parsed.body.reason) }
      const accepted = () => HttpResponse.json({ id: o.id, order: null }, { status: 202 })
      const retried = o.refunds.find((r) => r.key === key)
      if (retried) {
        if (retried.amount_paise !== asked.amount_paise || retried.reason !== asked.reason) return fail(409, 'idempotency_conflict', 'This request was already used for a different change.')
        retried.state = 'accepted'
        return accepted()
      }
      const other: OrderRefund | undefined = o.refunds.find((r) => r.state === 'accepted') ?? o.refunds[0]
      if (other?.state === 'accepted') return fail(409, 'refund_already_sent', 'A refund was already sent for this order.')
      if (other) return fail(409, 'refund_unconfirmed', 'A refund for this order may already have been made. Reload it, then retry that refund.')
      if (o.payment_status !== 'paid' || !REFUNDABLE.includes(o.status)) return changed()
      if (asked.amount_paise > o.total_paise) return fail(422, 'validation_error', 'Request validation failed', { amount_paise: 'Refund the order’s total or less.' })
      o.refunds.push({ key, ...asked, state: 'accepted', requested_at: iso() })
      return accepted()
    })),
  ]
}
