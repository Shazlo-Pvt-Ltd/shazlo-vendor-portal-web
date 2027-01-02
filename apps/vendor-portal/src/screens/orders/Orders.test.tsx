import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { delay, http, HttpResponse } from 'msw'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { DEMO_STAFF } from '../../mocks/db'
import { formatINR } from '../../lib/format'
import { demoOrderId } from '../../mocks/orders'
import { renderApp, type Viewport } from '../../test/render'
import { setupMockApi } from '../../test/server'

const { server, db } = setupMockApi()
const SLOW = { timeout: 12_000 }

beforeAll(async () => {
  await Promise.all([import('./OrderList'), import('./OrderDetail')])
})

// The demo seed (src/mocks/orders.ts).
const NEW = demoOrderId(1)
const ONLINE_UNPAID = demoOrderId(2)
const OVERDUE = demoOrderId(3)
const CONFIRMED = demoOrderId(4)
const SHIPPED = demoOrderId(5)
const DELETED_CUSTOMER = demoOrderId(6)
const CANCELLED = demoOrderId(7)
const RETURN = demoOrderId(8)
const THEIRS = demoOrderId(99)
const PHONE = '+919876543210'

const order = (id: string) => db().orders.find((o) => o.id === id)!

/** Every POST to an order, as the server took it. */
function actionsSent() {
  const sent: string[] = []
  server.use(
    http.post('*/v1/vendor/orders/:id/:action', ({ params }) => {
      sent.push(String(params.action))
    }),
  )
  return sent
}

async function openList(route = '/orders', viewport: Viewport = 'mobile') {
  const view = await renderApp({ route, viewport })
  await screen.findByRole('heading', { level: 1, name: 'Orders' }, SLOW)
  return view
}

async function openOrder(id: string, viewport: Viewport = 'mobile') {
  const view = await renderApp({ route: `/orders/${id}`, viewport })
  await screen.findByRole('heading', { level: 1, name: `Order ${order(id).number}` }, SLOW)
  return view
}

const button = (name: string) => screen.getByRole('button', { name })
const region = (name: string) => screen.getByRole('region', { name })
const cards = async () => within(await screen.findByRole('list', { name: 'Orders' }, SLOW)).getAllByRole('listitem')

describe('the order list', () => {
  it('opens on the new orders, newest first, with what the seller receives and by when to confirm', async () => {
    await openList()
    const items = await cards()
    expect(items.map((li) => within(li).getByText(/^Order SZ-/).textContent)).toEqual(['Order SZ-10231', 'Order SZ-10232', 'Order SZ-10233'])
    const first = within(items[0]!)
    expect(first.getByText('New')).toBeInTheDocument()
    expect(first.getByText('Cash on delivery')).toBeInTheDocument()
    expect(first.getByText(/^You receive ₹/)).toBeInTheDocument()
    expect(first.getByText(/^Confirm by (today|tomorrow), \d\d:\d\d$/)).toBeInTheDocument()
    expect(first.getByRole('link')).toHaveAttribute('href', `/orders/${NEW}`)
    expect(within(items[1]!).getByText('Online · Not paid yet')).toBeInTheDocument()
    expect(within(items[2]!).getByText('Overdue')).toBeInTheDocument()
    // Another brand's order is nowhere, and no phone number is in a list.
    expect(screen.queryByText(/SZ-20001/)).toBeNull()
    expect(document.body.textContent).not.toContain(PHONE)
  })

  it('is a table on a laptop', async () => {
    await openList('/orders', 'desktop')
    const table = await screen.findByRole('table', { name: 'Orders' }, SLOW)
    expect(within(table).getAllByRole('columnheader').map((h) => h.textContent)).toEqual(['Order', 'Placed', 'Total', 'You receive', 'Payment', 'Status'])
    expect(within(table).getAllByRole('row')).toHaveLength(4)
    expect(within(table).getByRole('link', { name: 'SZ-10231' })).toHaveAttribute('href', `/orders/${NEW}`)
  })

  it('has a tab for each state, kept in the address', async () => {
    const { user, router } = await openList()
    // The count arrives on its own.
    await waitFor(() => expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual(['New 3', 'To ship', 'Shipped', 'Delivered', 'Cancelled', 'All']), SLOW)
    await user.click(screen.getByRole('tab', { name: 'To ship' }))
    await screen.findByText('Order SZ-10234', undefined, SLOW)
    expect(router.state.location.search).toBe('?tab=to-ship')
    await user.click(screen.getByRole('tab', { name: 'All' }))
    await waitFor(async () => expect(await cards()).toHaveLength(8), SLOW)
    await user.click(screen.getByRole('tab', { name: /^New/ }))
    await waitFor(() => expect(router.state.location.search).toBe(''))
  })

  it('ignores a tab or a page it does not know', async () => {
    await openList('/orders?tab=returns&page=-3')
    expect(await cards()).toHaveLength(3)
  })

  it('says so when a tab is empty, and offers all orders', async () => {
    db().orders = db().orders.filter((o) => o.status !== 'placed')
    const { user } = await openList()
    await screen.findByRole('heading', { name: 'No new orders' }, SLOW)
    await user.click(button('Show all orders'))
    await waitFor(async () => expect(await cards()).toHaveLength(5), SLOW)
  })

  it('pages through a long list, and a page past the end shows the last one', async () => {
    const base = order(NEW)
    const t = Date.parse(base.placed_at)
    for (let i = 0; i < 25; i++) db().orders.push({ ...base, id: demoOrderId(1000 + i), number: `SZ-9${i}`, placed_at: new Date(t - (i + 1) * 60_000).toISOString() })
    const { user, router } = await openList()
    await screen.findByText('1–10 of 28', undefined, SLOW)
    await user.click(button('Next'))
    await screen.findByText('11–20 of 28', undefined, SLOW)
    await act(() => router.navigate('/orders?page=99'))
    await screen.findByText('21–28 of 28', undefined, SLOW)
    expect(router.state.location.search).toBe('?page=3')
  })

  it('does not answer for a tab before that tab has loaded', async () => {
    db().orders = db().orders.filter((o) => o.status !== 'placed')
    const { user } = await openList()
    await screen.findByRole('heading', { name: 'No new orders' }, SLOW)
    server.use(http.get('*/v1/vendor/orders', () => delay('infinite')))
    await user.click(screen.getByRole('tab', { name: 'All' }))
    await screen.findByRole('status', { name: 'Loading orders' })
    expect(screen.queryByRole('heading', { name: 'No orders yet' })).toBeNull()
  })

  it('does not show one tab’s orders under another while that one loads', async () => {
    const { user } = await openList()
    await cards()
    server.use(http.get('*/v1/vendor/orders', () => delay('infinite')))
    await user.click(screen.getByRole('tab', { name: 'Delivered' }))
    await screen.findByRole('status', { name: 'Loading orders' })
    expect(screen.queryByRole('list', { name: 'Orders' })).toBeNull()
  })

  it('picks up a new order while it stays open', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      await openList()
      expect(await cards()).toHaveLength(3)
      db().orders.push({ ...order(NEW), id: demoOrderId(700), number: 'SZ-70000', placed_at: new Date().toISOString() })
      await act(() => vi.advanceTimersByTimeAsync(61_000))
      await screen.findByText('Order SZ-70000', undefined, SLOW)
    } finally {
      vi.useRealTimers()
    }
  })

  it('never counts past the total while the next page loads', async () => {
    const base = order(NEW)
    for (let i = 0; i < 10; i++) db().orders.push({ ...base, id: demoOrderId(1000 + i), number: `SZ-9${i}` })
    const { user } = await openList()
    await screen.findByText('1–10 of 13', undefined, SLOW)
    server.use(http.get('*/v1/vendor/orders', () => delay('infinite')))
    await user.click(button('Next'))
    await screen.findByRole('progressbar', { name: 'Updating orders' })
    expect(screen.getByText('11–13 of 13')).toBeInTheDocument()
  })

  it.each([['mobile' as const], ['desktop' as const]])('says nothing is received for a cancelled or refunded order in the list on %s', async (viewport) => {
    Object.assign(order(NEW), { status: 'refunded' })
    await openList('/orders?tab=all', viewport)
    await screen.findAllByText(/SZ-10231/, undefined, SLOW)
    const row = (number: string) => within(screen.getByText(new RegExp(`${number}$`)).closest(viewport === 'mobile' ? 'li' : 'tr')!)
    for (const [number, id] of [['SZ-10231', NEW], ['SZ-10237', CANCELLED]] as const) {
      expect(row(number).queryByText(/You receive/)).toBeNull()
      expect(row(number).queryByText(formatINR(order(id).vendor_net_paise))).toBeNull()
    }
    // The others still say it.
    expect(row('SZ-10232').getByText(new RegExp(formatINR(order(ONLINE_UNPAID).vendor_net_paise)))).toBeInTheDocument()
  })

  it.each([['mobile' as const], ['desktop' as const]])('says nothing is received once the payment is refunded, whatever the status says, on %s', async (viewport) => {
    Object.assign(order(NEW), { status: 'delivered', payment_status: 'refunded' })
    await openList('/orders?tab=all', viewport)
    await screen.findAllByText(/SZ-10231/, undefined, SLOW)
    const row = within(screen.getByText(/SZ-10231$/).closest<HTMLElement>(viewport === 'mobile' ? 'li' : 'tr')!)
    expect(row.getByText(/Payment refunded/)).toBeInTheDocument()
    expect(row.queryByText(/You receive/)).toBeNull()
    expect(row.queryByText(formatINR(order(NEW).vendor_net_paise))).toBeNull()
  })

  it('moves one page on a double click of Next or Previous', async () => {
    const base = order(NEW)
    for (let i = 0; i < 25; i++) db().orders.push({ ...base, id: demoOrderId(1000 + i), number: `SZ-9${i}` })
    const { user, router } = await openList()
    await screen.findByText('1–10 of 28', undefined, SLOW)
    await user.dblClick(button('Next'))
    await screen.findByText('11–20 of 28', undefined, SLOW)
    expect(router.state.location.search).toBe('?page=2')
    await act(() => router.navigate('/orders?page=3'))
    await screen.findByText('21–28 of 28', undefined, SLOW)
    await user.dblClick(button('Previous'))
    await screen.findByText('11–20 of 28', undefined, SLOW)
    expect(router.state.location.search).toBe('?page=2')
  })

  it('says when the orders do not load, and tries again', async () => {
    db().faults.push({ path: '/v1/vendor/orders', network: true }, { path: '/v1/vendor/orders', network: true })
    const { user } = await openList()
    await screen.findByText('Your orders did not load', undefined, SLOW)
    await user.click(button('Try again'))
    expect(await cards()).toHaveLength(3)
  })
})

describe('one order', () => {
  it('shows its items and the server’s money figures, and no phone number before confirming', async () => {
    Object.assign(order(NEW), { subtotal_paise: 100_000, delivery_fee_paise: 5_000, total_paise: 123_400, commission_bps: 1250, commission_paise: 999, vendor_net_paise: 88_800 })
    await openOrder(NEW)
    const money = within(region('Money'))
    // Not added up again: the figures shown are the ones sent, even where they do not add up.
    for (const text of ['₹1,000', '₹50', '₹1,234', 'Commission (12.5%)', '₹9.99', '₹888', 'Cash on delivery']) {
      expect(money.getByText(text)).toBeInTheDocument()
    }
    expect(within(region('Items')).getByText('Bandhani Silk Dupatta')).toBeInTheDocument()
    expect(within(region('Items')).getByText(/^One size · /)).toBeInTheDocument()
    // In one column the history comes last.
    expect([...document.querySelectorAll('main h2')].map((h) => h.textContent)).toEqual(['Items', 'Customer', 'Money', 'History'])
    expect(within(region('Items')).getByText(/Size M · Rust · Qty 2/)).toBeInTheDocument()
    const customer = within(region('Customer'))
    expect(customer.getByText('Priya Nair')).toBeInTheDocument()
    expect(customer.getByText('22 Lake View Apartments')).toBeInTheDocument()
    expect(customer.getByText('The phone number shows here once you confirm the order.')).toBeInTheDocument()
    expect(document.body.innerHTML).not.toContain('9876543210')
    expect(await within(region('History')).findByText('New', undefined, SLOW)).toBeInTheDocument()
  })

  it('gives a confirmed order’s number as a call link', async () => {
    await openOrder(CONFIRMED)
    expect(within(region('Customer')).getByRole('link', { name: `Call ${PHONE}` })).toHaveAttribute('href', `tel:${PHONE}`)
  })

  it('says when the customer’s details are gone', async () => {
    await openOrder(DELETED_CUSTOMER)
    expect(within(region('Customer')).getByText('The customer’s details are no longer available.')).toBeInTheDocument()
    expect(within(region('Customer')).queryByRole('link')).toBeNull()
  })

  it.each(['cancelled', 'returned', 'refunded'] as const)('shows no commission and nothing received for a %s order', async (status) => {
    order(CANCELLED).status = status
    await openOrder(CANCELLED)
    const money = within(region('Money'))
    expect(money.queryByText('You receive')).toBeNull()
    expect(money.queryByText(/^Commission/)).toBeNull()
    expect(money.getByText('Total')).toBeInTheDocument()
  })

  it.each(['placed', 'delivered', 'return_requested'] as const)('shows no commission and nothing received for a %s order whose payment was refunded', async (status) => {
    Object.assign(order(NEW), { status, payment_status: 'refunded' })
    await openOrder(NEW)
    const money = within(region('Money'))
    expect(money.queryByText('You receive')).toBeNull()
    expect(money.queryByText(/^Commission/)).toBeNull()
    expect(money.getByText('Total')).toBeInTheDocument()
    expect(money.getByText(/Payment refunded/)).toBeInTheDocument()
  })

  it('stops saying what the seller receives once they cancel', async () => {
    const { user } = await openOrder(NEW)
    expect(within(region('Money')).getByText('You receive')).toBeInTheDocument()
    await user.click(button('Cancel order'))
    const sheet = within(await screen.findByRole('dialog'))
    await user.type(sheet.getByRole('textbox', { name: /^Why are you cancelling/ }), 'Out of stock')
    await user.click(sheet.getByRole('button', { name: 'Cancel order' }))
    await screen.findByText('Order cancelled.', undefined, SLOW)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull(), SLOW)
    expect(within(region('Money')).queryByText('You receive')).toBeNull()
  })

  it('shows the courier and tracking number of a shipped order', async () => {
    Object.assign(order(SHIPPED), { courier_name: 'Delhivery', tracking_ref: 'AB123456' })
    await openOrder(SHIPPED)
    const delivery = within(region('Delivery'))
    expect(delivery.getByText('Courier')).toBeInTheDocument()
    expect(delivery.getByText('Delhivery')).toBeInTheDocument()
    expect(delivery.getByText('Tracking number')).toBeInTheDocument()
    expect(delivery.getByText('AB123456')).toBeInTheDocument()
  })

  it('shows only what was given, and nothing when nothing was', async () => {
    Object.assign(order(SHIPPED), { courier_name: null, tracking_ref: 'AB123456' })
    const { router } = await openOrder(SHIPPED)
    expect(within(region('Delivery')).queryByText('Courier')).toBeNull()
    Object.assign(order(DELETED_CUSTOMER), { courier_name: null, tracking_ref: null })
    await act(() => router.navigate(`/orders/${DELETED_CUSTOMER}`))
    await screen.findByRole('heading', { level: 1, name: 'Order SZ-10236' }, SLOW)
    expect(screen.queryByRole('region', { name: 'Delivery' })).toBeNull()
  })

  it('shows no courier before the order is shipped', async () => {
    // Our team may enter the details before the seller marks it.
    Object.assign(order(CONFIRMED), { courier_name: 'Delhivery', tracking_ref: 'AB123456' })
    await openOrder(CONFIRMED)
    expect(screen.queryByRole('region', { name: 'Delivery' })).toBeNull()
  })

  it('shows why a cancelled order was cancelled', async () => {
    await openOrder(CANCELLED)
    expect(screen.getAllByText('Reason: This size is out of stock.').length).toBeGreaterThan(0)
  })

  it('says a return is handled by our team, and offers nothing to press', async () => {
    await openOrder(RETURN)
    expect(screen.getByText('Our team will contact you about this return.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Confirm|Mark as|Cancel/ })).toBeNull()
  })

  it('offers no action on a shipped order', async () => {
    await openOrder(SHIPPED)
    expect(screen.queryByRole('button', { name: /Confirm|Mark as|Cancel/ })).toBeNull()
  })

  it.each([
    ['another brand’s order', THEIRS],
    ['an order that is not there', demoOrderId(555)],
    ['an address that is no order', 'nope'],
  ])('says %s was not found', async (_name, id) => {
    await renderApp({ route: `/orders/${id}`, viewport: 'mobile' })
    await screen.findByRole('heading', { level: 1, name: 'This order was not found' }, SLOW)
    expect(screen.getByRole('link', { name: 'See your orders' })).toHaveAttribute('href', '/orders')
    expect(screen.queryByText(/SZ-20001|Another Shopper/)).toBeNull()
  })

  it('says when it does not load, and tries again', async () => {
    db().faults.push({ path: `/v1/vendor/orders/${NEW}`, status: 500 })
    const { user } = await renderApp({ route: `/orders/${NEW}`, viewport: 'mobile' })
    await screen.findByText('This order did not load', undefined, SLOW)
    await user.click(button('Try again'))
    await screen.findByRole('heading', { level: 1, name: 'Order SZ-10231' }, SLOW)
  })
})

describe('acting on an order', () => {
  it('confirms and ships from a phone', async () => {
    const { user } = await openOrder(NEW)
    await user.click(button('Confirm order'))
    const done = await screen.findByText('Order confirmed.', undefined, SLOW)
    // Said where the seller sees it: focus moves there, the buttons being at the bottom of the screen.
    expect(done.closest('[tabindex="-1"]')).toHaveFocus()
    expect(await screen.findByRole('link', { name: `Call ${PHONE}` }, SLOW)).toBeInTheDocument()

    await user.click(button('Mark as shipped'))
    const sheet = within(await screen.findByRole('dialog', { name: 'Mark as shipped' }))
    await user.type(sheet.getByRole('textbox', { name: 'Courier' }), 'Delhivery')
    await user.click(sheet.getByRole('button', { name: 'Mark as shipped' }))
    await screen.findByText('Marked as shipped.', undefined, SLOW)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull(), SLOW)
    expect(order(NEW).status).toBe('shipped')
    expect(await within(await screen.findByRole('region', { name: 'Delivery' })).findByText('Delhivery', undefined, SLOW)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Mark as|Cancel/ })).toBeNull()
    await within(region('History')).findByText('Shipped', undefined, SLOW)
  })

  it('ships with neither courier nor tracking number', async () => {
    const bodies: unknown[] = []
    server.use(http.post('*/v1/vendor/orders/:id/ship', async ({ request }) => void bodies.push(await request.clone().json())))
    const { user } = await openOrder(CONFIRMED)
    await user.click(button('Mark as shipped'))
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Mark as shipped' }))
    await screen.findByText('Marked as shipped.', undefined, SLOW)
    expect(bodies).toEqual([{}])
  })

  it('is open to staff too', async () => {
    const { user } = await renderApp({ route: `/orders/${NEW}`, viewport: 'desktop', credentials: DEMO_STAFF })
    await user.click(await screen.findByRole('button', { name: 'Confirm order' }, SLOW))
    await screen.findByText('Order confirmed.', undefined, SLOW)
  })

  it('cancels only with a reason, on a second press', async () => {
    const sent = actionsSent()
    const { user } = await openOrder(NEW)
    await user.click(button('Cancel order'))
    const sheet = within(await screen.findByRole('dialog', { name: 'Cancel this order?' }))
    expect(sent).toEqual([])
    const reason = sheet.getByRole('textbox', { name: /^Why are you cancelling/ })
    await user.type(reason, '   ')
    await user.click(sheet.getByRole('button', { name: 'Cancel order' }))
    expect(sheet.getByText('Say why you are cancelling.')).toBeInTheDocument()
    expect(reason).toHaveFocus()
    expect(sent).toEqual([])
    await user.clear(reason)
    await user.type(reason, 'Out of stock')
    await user.click(sheet.getByRole('button', { name: 'Cancel order' }))
    await screen.findByText('Order cancelled.', undefined, SLOW)
    expect(order(NEW).cancel_reason).toBe('Out of stock')
    expect(sent).toEqual(['cancel'])
  })

  it('keeps the order when the seller backs out', async () => {
    const sent = actionsSent()
    const { user } = await openOrder(NEW)
    await user.click(button('Cancel order'))
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Keep order' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull(), SLOW)
    expect(button('Cancel order')).toHaveFocus()
    expect(sent).toEqual([])
  })

  it('waits for the customer’s payment', async () => {
    const { user } = await openOrder(ONLINE_UNPAID)
    await user.click(button('Confirm order'))
    await screen.findByText('Waiting for the customer’s payment.', undefined, SLOW)
    expect(button('Confirm order')).toBeEnabled()
  })

  it('says what the server says when someone else changed it first, and reads it again', async () => {
    const { user } = await openOrder(NEW)
    // Another tab, or another person in the team.
    Object.assign(order(NEW), { status: 'cancelled', version: 2, cancel_reason: 'Asked for' })
    await user.click(button('Confirm order'))
    await screen.findByText('The order can no longer be changed this way. Reload it.', undefined, SLOW)
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Confirm order' })).toBeNull(), SLOW)
    expect(screen.getByText('Cancelled')).toBeInTheDocument()
  })

  it('says an unanswered action may have been saved, and sends nothing more until refreshed', async () => {
    const sent = actionsSent()
    db().faults.push({ method: 'POST', path: `/v1/vendor/orders/${NEW}/confirm`, network: true })
    const { user } = await openOrder(NEW)
    await user.click(button('Confirm order'))
    await screen.findByText('This may have been saved. Refresh before trying again.', undefined, SLOW)
    expect(button('Confirm order')).toBeDisabled()
    expect(button('Cancel order')).toBeDisabled()
    // The request is not sent again by itself.
    expect(sent).toHaveLength(1)
    await user.click(button('Refresh'))
    await waitFor(() => expect(button('Confirm order')).toBeEnabled(), SLOW)
    expect(screen.queryByText(/may have been saved/)).toBeNull()
    expect(screen.getByRole('heading', { level: 1 })).toHaveFocus()
  })

  it('stays unanswered while a refresh cannot reach the server', async () => {
    db().faults.push({ method: 'POST', path: `/v1/vendor/orders/${NEW}/confirm`, network: true })
    const { user } = await openOrder(NEW)
    await user.click(button('Confirm order'))
    await screen.findByRole('button', { name: 'Refresh' }, SLOW)
    db().faults.push({ method: 'GET', path: `/v1/vendor/orders/${NEW}`, network: true })
    await user.click(button('Refresh'))
    await waitFor(() => expect(button('Refresh')).toBeEnabled(), SLOW)
    expect(screen.getByText('This may have been saved. Refresh before trying again.')).toBeInTheDocument()
    expect(button('Confirm order')).toBeDisabled()
  })

  it('keeps what was typed when nothing was changed', async () => {
    db().faults.push({ method: 'POST', path: `/v1/vendor/orders/${CONFIRMED}/ship`, status: 503, code: 'service_unavailable', message: 'We could not reach the store system. Nothing was changed. Try again.' })
    const { user } = await openOrder(CONFIRMED)
    await user.click(button('Mark as shipped'))
    const sheet = within(await screen.findByRole('dialog'))
    await user.type(sheet.getByRole('textbox', { name: 'Tracking number' }), 'AB123')
    await user.click(sheet.getByRole('button', { name: 'Mark as shipped' }))
    expect(await sheet.findByRole('alert', undefined, SLOW)).toHaveTextContent('Nothing was changed')
    expect(sheet.getByRole('textbox', { name: 'Tracking number' })).toHaveValue('AB123')
    await user.click(sheet.getByRole('button', { name: 'Mark as shipped' }))
    await screen.findByText('Marked as shipped.', undefined, SLOW)
  })

  it('puts a refused field’s message on the field', async () => {
    db().faults.push({ method: 'POST', path: `/v1/vendor/orders/${CONFIRMED}/ship`, status: 422, code: 'validation_error', message: 'Request validation failed', details: [{ loc: ['body', 'courier_name'], msg: 'Value error, use visible characters', type: 'value_error' }] })
    const { user } = await openOrder(CONFIRMED)
    await user.click(button('Mark as shipped'))
    const sheet = within(await screen.findByRole('dialog'))
    await user.click(sheet.getByRole('button', { name: 'Mark as shipped' }))
    await sheet.findByText('use visible characters', undefined, SLOW)
    expect(sheet.getByRole('textbox', { name: 'Courier' })).toHaveAttribute('aria-invalid', 'true')
  })

  it('sends a double click once, and the second click opens nothing', async () => {
    const sent = actionsSent()
    const { user } = await openOrder(NEW)
    await user.dblClick(button('Confirm order'))
    await screen.findByText('Order confirmed.', undefined, SLOW)
    expect(sent).toEqual(['confirm'])
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('sends a form submitted twice at once only once', async () => {
    const sent = actionsSent()
    const { user } = await openOrder(CONFIRMED)
    await user.click(button('Mark as shipped'))
    const dialog = await screen.findByRole('dialog')
    const form = dialog.querySelector('form')!
    act(() => {
      fireEvent.submit(form)
      fireEvent.submit(form)
    })
    await screen.findByText('Marked as shipped.', undefined, SLOW)
    expect(sent).toEqual(['ship'])
  })

  it('goes from the courier to the tracking number on Enter, and ships nothing yet', async () => {
    const sent = actionsSent()
    const { user } = await openOrder(CONFIRMED)
    await user.click(button('Mark as shipped'))
    const sheet = within(await screen.findByRole('dialog'))
    await user.type(sheet.getByRole('textbox', { name: 'Courier' }), 'Delhivery{Enter}')
    expect(sheet.getByRole('textbox', { name: 'Tracking number' })).toHaveFocus()
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(sent).toEqual([])
    // Enter in the last field sends both.
    await user.keyboard('AB123{Enter}')
    await screen.findByText('Marked as shipped.', undefined, SLOW)
    expect(sent).toEqual(['ship'])
  })

  it('ignores a held Enter in the sheet', async () => {
    const { user } = await openOrder(CONFIRMED)
    await user.click(button('Mark as shipped'))
    const field = within(await screen.findByRole('dialog')).getByRole('textbox', { name: 'Tracking number' })
    expect(fireEvent.keyDown(field, { key: 'Enter', repeat: true })).toBe(false)
    expect(fireEvent.keyDown(field, { key: 'Enter' })).toBe(true)
  })

  it('shows what Core answered while the copy has not caught up', async () => {
    // Core answers at once; vendor-api's copy changes only when Core's event arrives.
    server.use(http.post('*/v1/vendor/orders/:id/confirm', ({ params }) => HttpResponse.json({ id: String(params.id), status: 'confirmed', payment_status: 'pending', version: 2 })))
    const { user } = await openOrder(NEW)
    await user.click(button('Confirm order'))
    await screen.findByText('Order confirmed.', undefined, SLOW)
    // The copy still says placed, and is read again; the screen does not go back to it.
    await waitFor(() => expect(button('Mark as shipped')).toBeInTheDocument(), SLOW)
    expect(screen.queryByRole('button', { name: 'Confirm order' })).toBeNull()
    expect(within(region('Customer')).getByText('The phone number will show here shortly.')).toBeInTheDocument()
    expect(order(NEW).status).toBe('placed')
  })

  it('reads the history and the count again once the copy has caught up', async () => {
    server.use(http.post('*/v1/vendor/orders/:id/confirm', ({ params }) => HttpResponse.json({ id: String(params.id), status: 'confirmed', payment_status: 'pending', version: 2 })))
    const { user } = await openOrder(NEW, 'desktop')
    await user.click(button('Confirm order'))
    await screen.findByText('The phone number will show here shortly.', undefined, SLOW)
    // Core's event arrives a moment later.
    const copy = order(NEW)
    Object.assign(copy, { status: 'confirmed', version: 2 })
    copy.history.push({ status: 'confirmed', at: new Date().toISOString(), reason: null })
    await screen.findByRole('link', { name: `Call ${PHONE}` }, SLOW)
    await within(region('History')).findByText('Confirmed', undefined, SLOW)
    const nav = screen.getByRole('navigation', { name: 'Seller sections' })
    await waitFor(() => expect(nav.querySelector('a[href="/orders"]')).toHaveAccessibleName(/2 new/), SLOW)
  })

  it('does not send the same action again after leaving the order and coming back', async () => {
    let sent = 0
    server.use(
      http.post('*/v1/vendor/orders/:id/confirm', async () => {
        sent += 1
        await delay('infinite')
      }),
    )
    const { user, router } = await openOrder(NEW)
    await user.click(button('Confirm order'))
    await waitFor(() => expect(sent).toBe(1), SLOW)
    await act(() => router.navigate('/orders'))
    await screen.findByRole('heading', { level: 1, name: 'Orders' }, SLOW)
    await act(() => router.navigate(`/orders/${NEW}`))
    await screen.findByRole('heading', { level: 1, name: 'Order SZ-10231' }, SLOW)
    expect(button('Confirm order')).toBeDisabled()
    expect(button('Cancel order')).toBeDisabled()
    // Another order is not held up by it.
    await act(() => router.navigate(`/orders/${CONFIRMED}`))
    await screen.findByRole('heading', { level: 1, name: 'Order SZ-10234' }, SLOW)
    expect(button('Mark as shipped')).toBeEnabled()
  })

  it('says when a refresh did not work, and keeps the focus there', async () => {
    db().faults.push({ method: 'POST', path: `/v1/vendor/orders/${NEW}/confirm`, network: true })
    const { user } = await openOrder(NEW)
    await user.click(button('Confirm order'))
    await screen.findByRole('button', { name: 'Refresh' }, SLOW)
    db().faults.push({ method: 'GET', path: `/v1/vendor/orders/${NEW}`, network: true })
    await user.click(button('Refresh'))
    const said = await screen.findByText('We could not refresh. Check your connection and try again.', undefined, SLOW)
    await waitFor(() => expect(said.closest('[tabindex="-1"]')).toHaveFocus())
  })

  it('brings a sheet’s message into view', async () => {
    const seen: string[] = []
    const before = Element.prototype.scrollIntoView
    Element.prototype.scrollIntoView = function (this: Element) {
      seen.push(this.textContent ?? '')
    }
    try {
      db().faults.push({ method: 'POST', path: `/v1/vendor/orders/${CONFIRMED}/ship`, status: 503, code: 'service_unavailable', message: 'We could not reach the store system. Nothing was changed. Try again.' })
      const { user } = await openOrder(CONFIRMED)
      await user.click(button('Mark as shipped'))
      const sheet = within(await screen.findByRole('dialog'))
      await user.click(sheet.getByRole('button', { name: 'Mark as shipped' }))
      await sheet.findByRole('alert', undefined, SLOW)
      expect(seen).toContain('We could not reach the store system. Nothing was changed. Try again.')
    } finally {
      Element.prototype.scrollIntoView = before
    }
  })

  it('shows an overdue order as overdue, still open to confirm', async () => {
    await openOrder(OVERDUE)
    expect(screen.getByText('Overdue')).toBeInTheDocument()
    expect(button('Confirm order')).toBeEnabled()
  })
})

describe('new orders elsewhere in the portal', () => {
  it.each([['mobile' as const], ['desktop' as const]])('are counted on Home on %s, with the first time to confirm by', async (viewport) => {
    const { user, router } = await renderApp({ route: '/', viewport })
    const card = within(await screen.findByRole('region', { name: '3 new orders to confirm' }, SLOW))
    // Past its time. How many are, the server does not say, so no number is given.
    expect(card.getByText('A confirm-by time has passed. Confirm now.')).toBeInTheDocument()
    expect(card.queryByText(/One is|overdue: confirm it/)).toBeNull()
    await user.click(card.getByRole('link', { name: 'See new orders' }))
    await waitFor(() => expect(router.state.location.pathname).toBe('/orders'))
  })

  it('names the soonest confirm-by time while none is late', async () => {
    db().orders = db().orders.filter((o) => o.id !== OVERDUE && o.id !== ONLINE_UNPAID)
    await renderApp({ route: '/', viewport: 'mobile' })
    const card = within(await screen.findByRole('region', { name: '1 new order to confirm' }, SLOW))
    expect(card.getByText(/^The first one: confirm by (today|tomorrow), \d\d:\d\d\.$/)).toBeInTheDocument()
  })

  it('are not mentioned on Home when there is none', async () => {
    db().orders = db().orders.filter((o) => o.status !== 'placed')
    await renderApp({ route: '/', viewport: 'mobile' })
    await screen.findByRole('navigation', { name: 'Main' }, SLOW)
    await waitFor(() => expect(within(screen.getByRole('navigation', { name: 'Main' })).getByRole('link', { name: 'Orders' })).toBeInTheDocument())
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(screen.queryByRole('region', { name: /new orders? to confirm/ })).toBeNull()
  })

  it.each([
    ['mobile' as const, 'Main'],
    ['tablet' as const, 'Seller sections'],
    ['desktop' as const, 'Seller sections'],
  ])('are counted on the Orders link on %s', async (viewport, nav) => {
    await renderApp({ route: '/orders', viewport })
    const places = await screen.findByRole('navigation', { name: nav }, SLOW)
    const link = () => places.querySelector('a[href="/orders"]')
    await waitFor(() => expect(link()).toHaveAccessibleName(/^Orders ?, 3 new$/), SLOW)
    expect(link()).toHaveAttribute('aria-current', 'page')
  })
})
