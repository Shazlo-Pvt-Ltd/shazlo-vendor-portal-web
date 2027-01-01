// Copy for the order screens (issue 459). One module per screen keeps a later Hindi translation in
// one place. The status and payment words are the ones docs/decisions/orders-and-payouts.md sets.
import type { OrderStatus, PaymentMethod, PaymentStatus } from '../api/model'
import { ONE_SIZE } from '../lib/catalog'

export const orderStatusWords = {
  placed: 'New',
  confirmed: 'Confirmed',
  shipped: 'Shipped',
  delivered: 'Delivered',
  cancelled: 'Cancelled',
  return_requested: 'Return requested',
  returned: 'Returned',
  refunded: 'Refunded',
} as const satisfies Record<OrderStatus, string>

export const paymentMethodWords = {
  cod: 'Cash on delivery',
  upi_on_delivery: 'UPI on delivery',
  online: 'Online',
} as const satisfies Record<PaymentMethod, string>

const paymentStatusWords = {
  pending: 'Not paid yet',
  paid: 'Paid',
  failed: 'Payment failed',
  refunded: 'Payment refunded',
} as const satisfies Record<PaymentStatus, string>

/** "Cash on delivery", "Online · Not paid yet". Money on delivery is not paid before it arrives. */
export function paymentLine(method: PaymentMethod, status: PaymentStatus): string {
  const word = paymentMethodWords[method]
  if (method !== 'online' && status === 'pending') return word
  return `${word} · ${paymentStatusWords[status]}`
}

const orders = (n: number) => `${n} new order${n === 1 ? '' : 's'}`

export const ordersCopy = {
  title: 'Orders',
  loading: 'Loading orders',
  updating: 'Updating orders',
  tabsLabel: 'Orders by status',
  listLabel: 'Orders',
  tabs: [
    { key: 'new', label: 'New', status: 'placed' },
    { key: 'to-ship', label: 'To ship', status: 'confirmed' },
    { key: 'shipped', label: 'Shipped', status: 'shipped' },
    { key: 'delivered', label: 'Delivered', status: 'delivered' },
    { key: 'cancelled', label: 'Cancelled', status: 'cancelled' },
    { key: 'all', label: 'All', status: undefined },
  ],
  columns: { order: 'Order', placed: 'Placed', total: 'Total', receive: 'You receive', payment: 'Payment', status: 'Status' },
  order: (number: string) => `Order ${number}`,
  placed: (when: string) => `Placed ${when}`,
  total: (amount: string) => `Total ${amount}`,
  receive: (amount: string) => `You receive ${amount}`,
  confirmBy: (when: string) => `Confirm by ${when}`,
  overdue: 'Overdue',
  empty: {
    new: { title: 'No new orders', body: 'New orders show up here for you to confirm.' },
    'to-ship': { title: 'Nothing to ship', body: 'Orders you have confirmed wait here until you ship them.' },
    shipped: { title: 'Nothing on the way', body: 'Orders you have shipped show up here until they are delivered.' },
    delivered: { title: 'No delivered orders', body: 'Delivered orders show up here.' },
    cancelled: { title: 'No cancelled orders', body: 'Cancelled orders show up here.' },
    all: { title: 'No orders yet', body: 'Orders for your products show up here.' },
    showAll: 'Show all orders',
    pastEnd: 'There are no orders on this page.',
    firstPage: 'Go to the first page',
  },
  pagination: {
    label: 'Pages of orders',
    showing: (from: number, to: number, total: number) => `${from}–${to} of ${total}`,
    previous: 'Previous',
    next: 'Next',
  },
  error: { title: 'Your orders did not load', retry: 'Try again' },
  home: {
    title: (n: number) => `${orders(n)} to confirm`,
    soonest: (when: string) => `The first one: confirm by ${when}.`,
    overdue: 'A confirm-by time has passed. Confirm now.',
    action: 'See new orders',
    error: 'We could not check for new orders',
  },
  // Read after "Orders" in the navigation: "Orders, 2 new".
  navCount: (n: number) => `${n} new`,
  detail: {
    loading: 'Loading the order',
    notFound: { title: 'This order was not found', body: 'Check the link, or find it in your orders.', back: 'See your orders' },
    error: { title: 'This order did not load', retry: 'Try again' },
    items: 'Items',
    // "One size" says what it is by itself.
    size: (size: string) => (size === ONE_SIZE ? size : `Size ${size}`),
    quantity: (n: number) => `Qty ${n}`,
    each: (price: string) => `${price} each`,
    money: 'Money',
    subtotal: 'Subtotal',
    deliveryFee: 'Delivery fee',
    total: 'Total',
    commission: (rate: string) => `Commission (${rate})`,
    receive: 'You receive',
    payment: 'Payment',
    customer: 'Customer',
    gone: 'The customer’s details are no longer available.',
    call: (phone: string) => `Call ${phone}`,
    phoneLater: 'The phone number shows here once you confirm the order.',
    phoneComing: 'The phone number will show here shortly.',
    delivery: 'Delivery',
    courier: 'Courier',
    tracking: 'Tracking number',
    history: 'History',
    historyEmpty: 'Nothing has happened to this order yet.',
    historyError: 'The history did not load',
    reason: (reason: string) => `Reason: ${reason}`,
    returnNote: 'Our team will contact you about this return.',
  },
  actions: {
    label: 'Order actions',
    confirm: 'Confirm order',
    confirming: 'Confirming…',
    ship: 'Mark as shipped',
    cancel: 'Cancel order',
  },
  shipSheet: {
    title: 'Mark as shipped',
    body: 'Courier and tracking number are optional.',
    courier: 'Courier',
    courierHint: 'For example Delhivery',
    tracking: 'Tracking number',
    submit: 'Mark as shipped',
    sending: 'Saving…',
    close: 'Not yet',
  },
  cancelSheet: {
    title: 'Cancel this order?',
    body: (number: string) => `Order ${number} will be cancelled. You cannot undo this.`,
    reason: 'Why are you cancelling?',
    reasonHint: 'For example: this size is out of stock.',
    reasonMissing: 'Say why you are cancelling.',
    submit: 'Cancel order',
    sending: 'Cancelling…',
    close: 'Keep order',
  },
  outcome: {
    // Worded from the status Core answered with, not from the button pressed.
    done: {
      placed: 'Saved. The order is still new.',
      confirmed: 'Order confirmed.',
      shipped: 'Marked as shipped.',
      delivered: 'This order is delivered.',
      cancelled: 'Order cancelled.',
      return_requested: 'A return has been asked for.',
      returned: 'This order is returned.',
      refunded: 'This order is refunded.',
    } as const satisfies Record<OrderStatus, string>,
    paymentPending: 'Waiting for the customer’s payment.',
    unanswered: 'This may have been saved. Refresh before trying again.',
    refresh: 'Refresh',
    refreshFailed: 'We could not refresh. Check your connection and try again.',
  },
} as const

export type OrderTab = (typeof ordersCopy.tabs)[number]['key']
