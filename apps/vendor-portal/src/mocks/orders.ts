import type { OrderDetailOut, OrderStateOut } from '../api/wire'
import type { MockDb, ProductRecord } from './db'

// Orders for the demo and the tests. In vendor-api they are a copy of Core's, changed by Core's
// events; here the mock is both, so an action shows at once.

/** An order as the mock keeps it: vendor-api's detail, its owner and its history. */
export interface OrderRecord extends Omit<OrderDetailOut, 'customer_phone'> {
  vendor_id: string
  /** Kept from the start; shown only as {@link PHONE_SHOWN} allows. */
  phone: string | null
  history: { status: OrderDetailOut['status']; at: string | null; reason: string | null }[]
}

type Status = OrderDetailOut['status']

/** vendor-api's rule (api/orders.py): the statuses an order reaches only by being confirmed. */
export const PHONE_SHOWN: ReadonlySet<Status> = new Set<Status>(['confirmed', 'shipped', 'delivered', 'return_requested', 'returned'])

/** Order ids are fixed, so a test or a link can name one. */
export const demoOrderId = (n: number) => `00000000-0000-4000-9000-${n.toString().padStart(12, '0')}`

const H = 3_600_000
const COMMISSION_BPS = 1200

interface Seed {
  n: number
  status: Status
  method?: OrderDetailOut['payment_method']
  payment?: OrderDetailOut['payment_status']
  /** Hours ago it was placed, and hours from now it must be confirmed by. */
  ago: number
  dueIn?: number
  customer: string | null
  lines: [sku: string, size: string, quantity: number][]
  reason?: string
  courier?: [name: string, tracking: string]
}

const SEEDS: Seed[] = [
  { n: 1, status: 'placed', ago: 2, dueIn: 22, customer: 'Priya Nair', lines: [['KS-BDN-022', 'One size', 1], ['KS-HCS-003', 'M', 2]] },
  { n: 2, status: 'placed', method: 'online', ago: 5, dueIn: 19, customer: 'Arjun Mehta', lines: [['KS-LCS-031', 'S', 1]] },
  { n: 3, status: 'placed', method: 'upi_on_delivery', ago: 30, dueIn: -6, customer: 'Farah Sheikh', lines: [['KS-CHK-018', 'L', 1]] },
  { n: 4, status: 'confirmed', ago: 26, customer: 'Sneha Iyer', lines: [['KS-SNG-008', 'M', 1]] },
  { n: 5, status: 'shipped', method: 'online', payment: 'paid', ago: 3 * 24, customer: 'Rahul Verma', lines: [['KS-KLM-002', 'One size', 1]], courier: ['Delhivery', 'DL48151623'] },
  { n: 6, status: 'delivered', payment: 'paid', ago: 9 * 24, customer: null, lines: [['KS-SHB-036', 'One size', 2]] },
  { n: 7, status: 'cancelled', ago: 11 * 24, customer: 'Neha Kapoor', lines: [['KS-KNT-012', 'S', 1]], reason: 'This size is out of stock.' },
  { n: 8, status: 'return_requested', payment: 'paid', ago: 13 * 24, customer: 'Ishita Rao', lines: [['KS-DAB-016', 'M', 1]] },
]

// The way to each status, for the history.
const PATH: Record<Status, Status[]> = {
  placed: ['placed'],
  confirmed: ['placed', 'confirmed'],
  shipped: ['placed', 'confirmed', 'shipped'],
  delivered: ['placed', 'confirmed', 'shipped', 'delivered'],
  cancelled: ['placed', 'cancelled'],
  return_requested: ['placed', 'confirmed', 'shipped', 'delivered', 'return_requested'],
  returned: ['placed', 'confirmed', 'shipped', 'delivered', 'return_requested', 'returned'],
  refunded: ['placed', 'confirmed', 'shipped', 'delivered', 'refunded'],
}

function itemOf(db: MockDb, product: ProductRecord, size: string, quantity: number, position: number) {
  const content = (product.live ?? product.working)!.content
  const variant = content.variants.find((v) => v.size === size) ?? content.variants[0]
  const front = content.images.find((i) => i.angle === 'front') ?? content.images[0]
  return {
    product_id: product.id,
    variant_id: variant?.id ?? demoOrderId(900 + position),
    title: content.title,
    size: variant?.size ?? size,
    color: content.main_colour,
    image_url: front ? (db.assets.get(front.asset_id)?.url ?? null) : null,
    unit_price_paise: variant?.price_paise ?? 99_900,
    quantity,
  }
}

interface NewOrder {
  id: string
  number: string
  vendor_id: string
  status: Status
  method: OrderDetailOut['payment_method']
  payment: OrderDetailOut['payment_status']
  customer: string | null
  items: OrderDetailOut['items']
  placedAt: number
  dueAt: number | null
  reason: string | null
  courier?: [name: string, tracking: string]
}

function orderOf(o: NewOrder): OrderRecord {
  const subtotal = o.items.reduce((sum, i) => sum + i.unit_price_paise * i.quantity, 0)
  const fee = subtotal < 199_900 ? 9_900 : 0
  const commission = Math.round((subtotal * COMMISSION_BPS) / 10_000)
  const history = PATH[o.status].map((status, i) => ({
    status,
    at: new Date(o.placedAt + i * H).toISOString(),
    reason: status === 'cancelled' ? o.reason : null,
  }))
  const at = (status: Status) => history.find((h) => h.status === status)?.at ?? null
  return {
    id: o.id,
    number: o.number,
    vendor_id: o.vendor_id,
    status: o.status,
    payment_method: o.method,
    payment_status: o.payment,
    total_paise: subtotal + fee,
    vendor_net_paise: subtotal - commission,
    placed_at: new Date(o.placedAt).toISOString(),
    confirmation_due_at: o.dueAt === null ? null : new Date(o.dueAt).toISOString(),
    subtotal_paise: subtotal,
    delivery_fee_paise: fee,
    commission_bps: COMMISSION_BPS,
    commission_paise: commission,
    items: o.items,
    customer_name: o.customer,
    phone: o.customer === null ? null : '+919876543210',
    address: o.customer === null ? null : { line1: '22 Lake View Apartments', line2: 'Bodakdev', landmark: 'Opposite the garden', city: 'Ahmedabad', state: 'Gujarat', pincode: '380054' },
    confirmed_at: at('confirmed'),
    shipped_at: at('shipped'),
    delivered_at: at('delivered'),
    cancelled_at: at('cancelled'),
    cancel_reason: o.reason,
    courier_name: o.courier?.[0] ?? null,
    tracking_ref: o.courier?.[1] ?? null,
    version: history.length,
    history,
  }
}

/** Kalki's orders, and one of another brand's that Kalki must never see. */
export function seedOrders(db: MockDb, vendorId: string, otherVendorId: string, now: number): void {
  for (const seed of SEEDS) {
    const items = seed.lines.map(([sku, size, quantity], i) => itemOf(db, db.products.find((p) => p.sku === sku)!, size, quantity, i))
    db.orders.push(
      orderOf({
        id: demoOrderId(seed.n),
        number: `SZ-${10230 + seed.n}`,
        vendor_id: vendorId,
        status: seed.status,
        method: seed.method ?? 'cod',
        payment: seed.payment ?? 'pending',
        customer: seed.customer,
        items,
        placedAt: now - seed.ago * H,
        dueAt: now + (seed.dueIn ?? 24 - seed.ago) * H,
        reason: seed.reason ?? null,
        courier: seed.courier,
      }),
    )
  }
  db.orders.push(
    orderOf({
      id: demoOrderId(99),
      number: 'SZ-20001',
      vendor_id: otherVendorId,
      status: 'placed',
      method: 'cod',
      payment: 'pending',
      customer: 'Another Shopper',
      items: [{ product_id: demoOrderId(901), variant_id: demoOrderId(902), title: 'Cotton stole', size: 'One size', color: null, image_url: null, unit_price_paise: 79_900, quantity: 1 }],
      placedAt: now - 3 * H,
      dueAt: now + 20 * H,
      reason: null,
    }),
  )
}

const NEXT = { confirm: 'confirmed', ship: 'shipped', cancel: 'cancelled' } as const
const FROM: Record<keyof typeof NEXT, ReadonlySet<Status>> = {
  confirm: new Set<Status>(['placed']),
  ship: new Set<Status>(['confirmed']),
  cancel: new Set<Status>(['placed', 'confirmed']),
}

/** What Core would answer: its refusal's code, or the order's new state (the order is changed). */
export function actOnOrder(order: OrderRecord, action: keyof typeof NEXT, at: string, reason: string | null, courier?: { courier_name: string | null; tracking_ref: string | null }): 'invalid_transition' | 'payment_pending' | OrderStateOut {
  if (!FROM[action].has(order.status)) return 'invalid_transition'
  if (action === 'confirm' && order.payment_method === 'online' && order.payment_status !== 'paid') return 'payment_pending'
  order.status = NEXT[action]
  order.version += 1
  order.history.push({ status: order.status, at, reason })
  if (action === 'confirm') order.confirmed_at = at
  if (action === 'ship') {
    order.shipped_at = at
    // A ship with no courier details leaves what is known.
    if (courier?.courier_name || courier?.tracking_ref) Object.assign(order, courier)
  }
  if (action === 'cancel') {
    order.cancelled_at = at
    order.cancel_reason = reason
  }
  return { id: order.id, status: order.status, payment_status: order.payment_status, version: order.version }
}
