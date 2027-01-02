// Seed and rules for the admin's order routes (vendor-api's api/admin_orders.py): the same states,
// limits and refusals, so the browser demo and the screens' tests behave like the real service.
// Core's event is not simulated separately: an action changes the order at once. A refund stays
// `paid` with its refund on record, as the copy does until Core reports the money paid back.

export type OrderStatus = 'placed' | 'confirmed' | 'shipped' | 'delivered' | 'cancelled' | 'return_requested' | 'returned' | 'refunded'
export type PaymentMethod = 'cod' | 'upi_on_delivery' | 'online'
export type PaymentStatus = 'pending' | 'paid' | 'failed' | 'refunded'

export interface OrderItem {
  title: string
  size: string | null
  color: string | null
  image_url: string | null
  unit_price_paise: number
  quantity: number
}

export interface OrderRefund {
  key: string
  amount_paise: number
  reason: string
  state: 'accepted' | 'unconfirmed'
  requested_at: string
}

export interface OrderCollection {
  key: string
  amount_paise: number
  reference: string
  state: 'accepted' | 'unconfirmed'
  requested_at: string
}

/** An order as vendor-api's copy keeps it, without the customer. */
export interface OrderRecord {
  id: string
  number: string
  vendor_id: string
  status: OrderStatus
  payment_method: PaymentMethod
  payment_status: PaymentStatus
  subtotal_paise: number
  delivery_fee_paise: number
  total_paise: number
  commission_bps: number
  commission_paise: number
  vendor_net_paise: number
  placed_at: string
  confirmation_due_at: string | null
  confirmed_at: string | null
  shipped_at: string | null
  delivered_at: string | null
  cancelled_at: string | null
  cancel_reason: string | null
  courier_name: string | null
  tracking_ref: string | null
  version: number
  items: OrderItem[]
  history: { status: OrderStatus; at: string | null; reason: string | null }[]
  refunds: OrderRefund[]
  collections: OrderCollection[]
}

const orderId = (n: number) => `0a0d0000-0000-4000-8000-${String(n).padStart(12, '0')}`

export const ORDER_IDS = {
  overdue: orderId(1048),
  placed: orderId(1047),
  confirmed: orderId(1046),
  shipped: orderId(1045),
  unpaid: orderId(1044),
  paid: orderId(1043),
  cancelled: orderId(1042),
  refunded: orderId(1041),
  returnRequested: orderId(1040),
} as const

const H = 3_600_000
const STEPS: OrderStatus[] = ['placed', 'confirmed', 'shipped', 'delivered']

type Seed = {
  id: string
  number: string
  vendorId: string
  status: OrderStatus
  payment: PaymentStatus
  method?: PaymentMethod
  ageHours: number
  /** Hours from now until the confirmation is due; negative once it has passed. */
  dueInHours?: number
  title?: string
  size?: string
}

export function seedOrders(now: number, vendors: { kalki: string; nila: string }): OrderRecord[] {
  const iso = (ms: number) => new Date(ms).toISOString()
  const seeds: Seed[] = [
    { id: ORDER_IDS.overdue, number: 'SZ-1048', vendorId: vendors.kalki, status: 'placed', payment: 'pending', ageHours: 30, dueInHours: -6 },
    { id: ORDER_IDS.placed, number: 'SZ-1047', vendorId: vendors.nila, status: 'placed', payment: 'pending', method: 'upi_on_delivery', ageHours: 2, dueInHours: 22, title: 'Handloom saree, indigo', size: 'One size' },
    { id: ORDER_IDS.confirmed, number: 'SZ-1046', vendorId: vendors.kalki, status: 'confirmed', payment: 'pending', ageHours: 40 },
    { id: ORDER_IDS.shipped, number: 'SZ-1045', vendorId: vendors.kalki, status: 'shipped', payment: 'pending', ageHours: 70 },
    { id: ORDER_IDS.unpaid, number: 'SZ-1044', vendorId: vendors.nila, status: 'delivered', payment: 'pending', ageHours: 120 },
    { id: ORDER_IDS.paid, number: 'SZ-1043', vendorId: vendors.kalki, status: 'delivered', payment: 'paid', ageHours: 150 },
    { id: ORDER_IDS.cancelled, number: 'SZ-1042', vendorId: vendors.nila, status: 'cancelled', payment: 'paid', method: 'online', ageHours: 160 },
    { id: ORDER_IDS.refunded, number: 'SZ-1041', vendorId: vendors.kalki, status: 'refunded', payment: 'refunded', method: 'online', ageHours: 200 },
    { id: ORDER_IDS.returnRequested, number: 'SZ-1040', vendorId: vendors.kalki, status: 'return_requested', payment: 'paid', ageHours: 260 },
  ]
  return seeds.map((seed) => {
    const placed = now - seed.ageHours * H
    const reached = STEPS.indexOf(seed.status)
    const path: OrderStatus[] = reached >= 0 ? STEPS.slice(0, reached + 1) : seed.status === 'cancelled' ? ['placed', 'cancelled'] : [...STEPS, seed.status]
    const history = path.map((status, i) => ({ status, at: iso(placed + (i * seed.ageHours * H) / (path.length + 1)), reason: status === 'cancelled' ? 'The customer asked us to.' : null }))
    const at = (status: OrderStatus) => history.find((h) => h.status === status)?.at ?? null
    const shipped = at('shipped') !== null
    return {
      id: seed.id,
      number: seed.number,
      vendor_id: seed.vendorId,
      status: seed.status,
      payment_method: seed.method ?? 'cod',
      payment_status: seed.payment,
      subtotal_paise: 100_000,
      delivery_fee_paise: 5_000,
      total_paise: 105_000,
      commission_bps: 1500,
      commission_paise: 15_000,
      vendor_net_paise: 85_000,
      placed_at: iso(placed),
      confirmation_due_at: seed.dueInHours === undefined ? null : iso(now + seed.dueInHours * H),
      confirmed_at: at('confirmed'),
      shipped_at: at('shipped'),
      delivered_at: at('delivered'),
      cancelled_at: at('cancelled'),
      cancel_reason: seed.status === 'cancelled' ? 'The customer asked us to.' : null,
      courier_name: shipped ? 'Delhivery' : null,
      tracking_ref: shipped ? 'AB123456' : null,
      version: path.length,
      items: [{ title: seed.title ?? 'Linen kurta', size: seed.size ?? 'M', color: null, image_url: null, unit_price_paise: 100_000, quantity: 1 }],
      history,
      refunds: [],
      collections: [],
    }
  })
}
