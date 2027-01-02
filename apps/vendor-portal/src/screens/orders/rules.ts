import { ApiError } from '../../api/errors'
import type { OrderStatus, PaymentStatus } from '../../api/model'
import { ordersCopy } from '../../copy/orders'
import { failureOf } from '../../lib/failure'

const copy = ordersCopy.outcome

// vendor-api's order ids. Anything else in the address is no order, and is not sent.
const ORDER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export const isOrderId = (id: string) => ORDER_ID.test(id)

export type Action = 'confirm' | 'ship' | 'cancel'

/** What a seller can do with an order in this state; the first is the main button. */
export function actionsFor(status: OrderStatus): readonly Action[] {
  if (status === 'placed') return ['confirm', 'cancel']
  if (status === 'confirmed') return ['ship', 'cancel']
  return []
}

/** Whether the seller is paid for this order: not for one that is over, or whose payment went back. */
export const paysSeller = ({ status, payment_status }: { status: OrderStatus; payment_status: PaymentStatus }) =>
  status !== 'cancelled' && status !== 'returned' && status !== 'refunded' && payment_status !== 'refunded'

/** Whether the parcel has left the seller. A cancelled order never did. */
export const hasShipped = (status: OrderStatus) => status === 'shipped' || status === 'delivered' || status === 'return_requested' || status === 'returned' || status === 'refunded'

/** Past the time to confirm it by. */
export function isOverdue(order: { status: OrderStatus; confirmation_due_at: string | null }, now: number = Date.now()): boolean {
  return order.status === 'placed' && order.confirmation_due_at !== null && Date.parse(order.confirmation_due_at) < now
}

/** A `tel:` address from the number the server sent, or null when it is not one. */
export function telHref(phone: string): string | null {
  const clean = phone.replace(/[^\d+]/g, '')
  return /^\+?\d{5,15}$/.test(clean) ? `tel:${clean}` : null
}

export type ActionFailure =
  /** No answer that says what happened: the change may have been made. */
  | { kind: 'unanswered' }
  /** vendor-api or Core said no: its words, and the order is read again. */
  | { kind: 'refused'; message: string }
  /** Nothing was changed, and the same form can be sent again. */
  | { kind: 'retry'; message: string; fields: Record<string, string> }

export function actionFailure(error: unknown): ActionFailure {
  if (!(error instanceof ApiError)) return { kind: 'unanswered' }
  if (error.status === 422) return { kind: 'retry', message: error.message, fields: error.fieldErrors }
  if (error.status === 429) return { kind: 'retry', message: failureOf(error).message, fields: {} }
  if (error.code === 'payment_pending') return { kind: 'refused', message: copy.paymentPending }
  if (error.status >= 500) {
    // vendor-api says so when Core was never asked; every other failure leaves it open.
    return error.code === 'service_unavailable' && error.message.includes('Nothing was changed')
      ? { kind: 'retry', message: error.message, fields: {} }
      : { kind: 'unanswered' }
  }
  return { kind: 'refused', message: error.message }
}
