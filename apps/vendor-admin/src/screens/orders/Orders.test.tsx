import { ORDER_IDS, VENDOR_IDS } from '@shazlo/mock-vendor-api'
import { onlineManager } from '@tanstack/react-query'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { describe, expect, it, onTestFinished } from 'vitest'
import { renderModule } from '../../test/render'
import { server } from '../../test/server'
import { setViewport } from '../../test/viewport'
import type * as M from '../../api/model'
import { actionsFor } from './OrderDetail'

// #460: Orders in the Vendors module. The list, one order, and the admin's actions, each a dialog
// that names the order and the amount before anything is sent. No customer details anywhere.

type View = ReturnType<typeof renderModule>

const heading = (name: string | RegExp) => screen.findByRole('heading', { level: 1, name }, { timeout: 10_000 })

async function openList(query = '') {
  const view = renderModule({ route: `/orders${query}` })
  await heading('Orders')
  return view
}

async function openOrder(id: string, number: string) {
  const view = renderModule({ route: `/orders/${id}` })
  await heading(number)
  return view
}

const table = () => screen.findByRole('table', { name: 'Orders' }, { timeout: 10_000 })
const rowsOf = (t: HTMLElement) => within(t).getAllByRole('row').slice(1)
const orderOf = (db: View['db'], id: string) => db.orders.find((o) => o.id === id)!
const region = (name: string) => screen.getByRole('region', { name })
const dialog = (name: string | RegExp) => screen.findByRole('dialog', { name })

// Every request for one action, as the server got it.
function watch(action: string) {
  const sent: { body: Record<string, unknown>; key: string | null }[] = []
  server.events.on('request:start', async ({ request }) => {
    if (request.method !== 'POST' || !request.url.endsWith(`/${action}`)) return
    sent.push({ body: (await request.clone().json()) as Record<string, unknown>, key: request.headers.get('Idempotency-Key') })
  })
  onTestFinished(() => void server.events.removeAllListeners())
  return sent
}

const serviceDown = (message: string) => HttpResponse.json({ error: { code: 'service_unavailable', message, request_id: 'r' } }, { status: 503 })
const UNCONFIRMED = 'We could not confirm this change. It may have been saved: reload to check before trying again.'

describe('Orders list', { timeout: 40_000 }, () => {
  it('opens on the orders that need confirmation, with the overdue one marked', async () => {
    await openList()
    expect(screen.getByRole('tab', { name: 'Needs confirmation' })).toHaveAttribute('aria-selected', 'true')
    const t = await table()
    await waitFor(() => expect(rowsOf(t)).toHaveLength(2))
    for (const column of ['Order', 'Vendor', 'Placed', 'Total', 'Payment', 'Status']) expect(within(t).getByRole('columnheader', { name: column })).toBeInTheDocument()
    const overdue = within(t).getByRole('link', { name: 'SZ-1048' }).closest('tr')!
    expect(overdue).toHaveTextContent('Kalki Studio')
    expect(overdue).toHaveTextContent('₹1,050')
    expect(overdue).toHaveTextContent('Cash on delivery')
    expect(overdue).toHaveTextContent('New')
    expect(within(overdue).getByText('Overdue')).toBeInTheDocument()
    const fine = within(t).getByRole('link', { name: 'SZ-1047' }).closest('tr')!
    expect(within(fine).queryByText('Overdue')).not.toBeInTheDocument()
    expect(within(t).getByRole('link', { name: 'SZ-1048' })).toHaveAttribute('href', `/orders/${ORDER_IDS.overdue}`)
  })

  it('shows each tab’s orders, keeps the tab in the address, and lists everything under All', async () => {
    const { user, router, db } = await openList()
    const t = await table()
    await user.click(screen.getByRole('tab', { name: 'Shipped' }))
    await waitFor(() => expect(within(t).queryByRole('link', { name: 'SZ-1048' })).not.toBeInTheDocument())
    await waitFor(() => expect(within(t).getByRole('link', { name: 'SZ-1045' })).toBeInTheDocument())
    expect(router.state.location.search).toBe('?status=shipped')
    await user.click(screen.getByRole('tab', { name: 'All' }))
    await waitFor(async () => expect(rowsOf(await table())).toHaveLength(db.orders.length))
    expect(router.state.location.search).toBe('?status=all')
    // An address nobody wrote shows the first tab, not an empty page.
    await act(() => router.navigate('/orders?status=nonsense'))
    await waitFor(() => expect(screen.getByRole('tab', { name: 'Needs confirmation' })).toHaveAttribute('aria-selected', 'true'))
  })

  it('says when a tab is empty, and offers to try again when the list did not load', async () => {
    server.use(http.get('*/v1/admin/orders', () => HttpResponse.json({ error: { code: 'bad_request', message: 'Down for a moment.', request_id: 'r' } }, { status: 400 }), { once: true }))
    const { user, db } = await openList()
    const alert = await screen.findByRole('alert', {}, { timeout: 10_000 })
    expect(alert).toHaveTextContent('Down for a moment.')
    db.orders = db.orders.filter((o) => o.status !== 'placed')
    await user.click(within(alert).getByRole('button', { name: 'Try again' }))
    expect(await screen.findByRole('heading', { name: 'No orders to confirm' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Show all orders' }))
    await waitFor(async () => expect(rowsOf(await table())).toHaveLength(db.orders.length))
  })

  it('loads a long list a page at a time', async () => {
    const { user, db } = renderModule({ route: '/orders?status=all' })
    const one = db.orders[0]!
    db.orders = Array.from({ length: 30 }, (_, i) => ({ ...one, id: `0a0d0000-0000-4000-8000-${String(i + 100).padStart(12, '0')}`, number: `SZ-${2000 + i}`, placed_at: new Date(Date.parse(one.placed_at) - i * 60_000).toISOString() }))
    await heading('Orders')
    const t = await table()
    await waitFor(() => expect(rowsOf(t)).toHaveLength(25))
    expect(screen.getByText('Showing 25 of 30')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Show more' }))
    await waitFor(() => expect(rowsOf(t)).toHaveLength(30))
    expect(screen.queryByRole('button', { name: 'Show more' })).not.toBeInTheDocument()
  })

  it('is cards on a phone, each one a link to its order', async () => {
    setViewport(390)
    await openList()
    const list = await screen.findByRole('list', { name: 'Orders' }, { timeout: 10_000 })
    await waitFor(() => expect(within(list).getAllByRole('listitem')).toHaveLength(2))
    expect(screen.queryByRole('table')).not.toBeInTheDocument()
    const card = within(list).getByRole('link', { name: 'SZ-1048' }).closest('li')!
    for (const fact of ['Kalki Studio', '₹1,050', 'Cash on delivery', 'New', 'Overdue']) expect(card).toHaveTextContent(fact)
  })
})

describe('One order', { timeout: 40_000 }, () => {
  it('shows items, money, the vendor, the courier and the history, and no customer', async () => {
    const { shell } = await openOrder(ORDER_IDS.shipped, 'SZ-1045')
    expect(within(region('Items')).getByText('Linen kurta')).toBeInTheDocument()
    expect(region('Items')).toHaveTextContent('Size M')
    const money = region('Money')
    for (const fact of ['Subtotal', '₹1,000', 'Delivery fee', '₹50', 'Total', '₹1,050', 'Commission (15%)', '₹150', 'Vendor receives', '₹850', 'Cash on delivery']) expect(money).toHaveTextContent(fact)
    expect(within(region('Vendor')).getByRole('link', { name: 'Kalki Studio' })).toHaveAttribute('href', `/vendors/${VENDOR_IDS.kalki}`)
    expect(region('Courier')).toHaveTextContent('Delhivery')
    expect(region('Courier')).toHaveTextContent('AB123456')
    const history = await within(region('History')).findAllByRole('listitem')
    expect(history.map((item) => item.textContent)).toEqual([expect.stringMatching(/^New/), expect.stringMatching(/^Confirmed/), expect.stringMatching(/^Shipped/)])
    expect(screen.queryByText(/customer name|address|phone/i)).not.toBeInTheDocument()
    await waitFor(() => expect(shell.titles().at(-1)).toEqual({ path: `/orders/${ORDER_IDS.shipped}`, title: 'SZ-1045' }))
  })

  it.each([
    ['placed', ORDER_IDS.overdue, 'SZ-1048', ['Cancel order']],
    ['confirmed', ORDER_IDS.confirmed, 'SZ-1046', ['Courier details', 'Cancel order']],
    ['shipped', ORDER_IDS.shipped, 'SZ-1045', ['Mark delivered', 'Courier details']],
    ['delivered, not paid', ORDER_IDS.unpaid, 'SZ-1044', ['Payment collected']],
    ['delivered and paid', ORDER_IDS.paid, 'SZ-1043', ['Refund']],
    ['cancelled and paid', ORDER_IDS.cancelled, 'SZ-1042', ['Refund']],
    ['refunded', ORDER_IDS.refunded, 'SZ-1041', []],
    ['return requested', ORDER_IDS.returnRequested, 'SZ-1040', []],
  ])('offers only what a %s order allows', async (_state, id, number, actions) => {
    await openOrder(id, number)
    const group = screen.queryByRole('group', { name: 'Order actions' })
    expect(group ? within(group).getAllByRole('button').map((b) => b.textContent) : []).toEqual(actions)
  })

  it.each([
    ['an id nobody has', '0a0d0000-0000-4000-8000-00000000ffff'],
    ['a mistyped id', 'nonsense'],
  ])('says %s is not found', async (_what, id) => {
    renderModule({ route: `/orders/${id}` })
    await heading('We could not find that order')
    expect(screen.getByRole('link', { name: 'Back to Orders' })).toHaveAttribute('href', '/orders')
  })

  it('offers to try again when the order did not load, and when only its history did not', async () => {
    server.use(
      http.get('*/v1/admin/orders/:id', () => HttpResponse.json({ error: { code: 'bad_request', message: 'Down.', request_id: 'r' } }, { status: 400 }), { once: true }),
      http.get('*/v1/admin/orders/:id/events', () => HttpResponse.json({ error: { code: 'bad_request', message: 'History down.', request_id: 'r' } }, { status: 400 }), { once: true }),
    )
    const { user } = renderModule({ route: `/orders/${ORDER_IDS.shipped}` })
    await user.click(await screen.findByRole('button', { name: 'Try again' }, { timeout: 10_000 }))
    await heading('SZ-1045')
    const history = region('History')
    if (within(history).queryByRole('button', { name: 'Try again' })) await user.click(within(history).getByRole('button', { name: 'Try again' }))
    expect(await within(history).findAllByRole('listitem')).toHaveLength(3)
  })
})

describe('Order actions', { timeout: 60_000 }, () => {
  it('takes a shipped cash order to delivered and collected, then refunds it', async () => {
    const { user, db, shell } = await openOrder(ORDER_IDS.shipped, 'SZ-1045')
    const delivered = watch('deliver')
    const collected = watch('payment-collected')
    const refunded = watch('refund')

    await user.click(screen.getByRole('button', { name: 'Mark delivered' }))
    let d = await dialog('Mark SZ-1045 delivered')
    expect(d).toHaveTextContent('SZ-1045 · ₹1,050')
    await user.click(within(d).getByRole('button', { name: 'Mark delivered' }))
    expect(await screen.findByRole('status', { name: 'Done' })).toHaveTextContent('SZ-1045 is now Delivered')
    expect(delivered.map((x) => x.body)).toEqual([{}])
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())

    await user.click(await screen.findByRole('button', { name: 'Payment collected' }))
    d = await dialog('Record payment for SZ-1045')
    expect(d).toHaveTextContent('SZ-1045 · ₹1,050')
    expect(within(d).getByRole('textbox', { name: 'Amount' })).toHaveValue('1050')
    await user.click(within(d).getByRole('button', { name: 'Record ₹1,050' }))
    expect(await within(d).findByText('Enter the remittance or UTR number.')).toBeInTheDocument()
    expect(collected).toHaveLength(0)
    await user.type(within(d).getByRole('textbox', { name: 'Remittance or UTR number' }), '  UTR 99812  ')
    await user.click(within(d).getByRole('button', { name: 'Record ₹1,050' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(collected.map((x) => x.body)).toEqual([{ amount_paise: 105_000, reference: 'UTR 99812' }])
    expect(collected[0]!.key).toMatch(/^[0-9a-f-]{36}$/)
    expect(orderOf(db, ORDER_IDS.shipped).payment_status).toBe('paid')
    // What was recorded stays on the page.
    await waitFor(() => expect(region('Money')).toHaveTextContent('UTR 99812'))
    expect(region('Money')).toHaveTextContent('Collected₹1,050')

    await user.click(await screen.findByRole('button', { name: 'Refund' }))
    d = await dialog('Refund SZ-1045')
    expect(d).toHaveTextContent('SZ-1045 · ₹1,050')
    const amount = within(d).getByRole('textbox', { name: 'Amount' })
    await user.clear(amount)
    await user.type(amount, '500.50')
    await user.type(within(d).getByRole('textbox', { name: 'Reason' }), 'Arrived damaged.')
    await user.click(within(d).getByRole('button', { name: 'Refund ₹500.50' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(refunded.map((x) => x.body)).toEqual([{ amount_paise: 50_050, reason: 'Arrived damaged.' }])
    expect(refunded[0]!.key).toMatch(/^[0-9a-f-]{36}$/)
    expect(await screen.findByRole('status', { name: 'Done' })).toHaveTextContent('Refund of ₹500.50 sent for SZ-1045')
    expect(shell.toasts()).toContainEqual({ level: 'success', message: 'Refund sent for SZ-1045' })
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Refund' })).not.toBeInTheDocument())
  })

  it('asks for both courier fields, and cancels only with a reason', async () => {
    const { user, db } = await openOrder(ORDER_IDS.confirmed, 'SZ-1046')
    await user.click(screen.getByRole('button', { name: 'Courier details' }))
    let d = await dialog('Courier details for SZ-1046')
    expect(d).toHaveTextContent('SZ-1046 · ₹1,050')
    await user.click(within(d).getByRole('button', { name: 'Save courier details' }))
    expect(await within(d).findByText('Enter the courier’s name.')).toBeInTheDocument()
    expect(within(d).getByText('Enter the tracking number.')).toBeInTheDocument()
    await user.type(within(d).getByRole('textbox', { name: 'Courier' }), 'Bluedart')
    await user.type(within(d).getByRole('textbox', { name: 'Tracking number' }), 'BD-77')
    await user.click(within(d).getByRole('button', { name: 'Save courier details' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    await waitFor(() => expect(region('Courier')).toHaveTextContent('BD-77'))

    await user.click(screen.getByRole('button', { name: 'Cancel order' }))
    d = await dialog('Cancel SZ-1046?')
    expect(d).toHaveTextContent('SZ-1046 · ₹1,050')
    await user.click(within(d).getByRole('button', { name: 'Cancel order' }))
    expect(await within(d).findByText('Say why the order is cancelled.')).toBeInTheDocument()
    expect(orderOf(db, ORDER_IDS.confirmed).status).toBe('confirmed')
    await user.type(within(d).getByRole('textbox', { name: 'Reason' }), 'Out of stock.')
    await user.click(within(d).getByRole('button', { name: 'Cancel order' }))
    await waitFor(() => expect(orderOf(db, ORDER_IDS.confirmed).status).toBe('cancelled'))
    expect(orderOf(db, ORDER_IDS.confirmed).cancel_reason).toBe('Out of stock.')
  })

  it('refuses amounts outside the limits before sending', async () => {
    const { user } = await openOrder(ORDER_IDS.unpaid, 'SZ-1044')
    const collected = watch('payment-collected')
    await user.click(screen.getByRole('button', { name: 'Payment collected' }))
    let d = await dialog('Record payment for SZ-1044')
    const amount = within(d).getByRole('textbox', { name: 'Amount' })
    await user.type(within(d).getByRole('textbox', { name: 'Remittance or UTR number' }), 'UTR 1')
    for (const [typed, says] of [
      ['1000', 'Enter ₹1,050, the order’s total. Settle a short or over amount with the courier first.'],
      ['', 'Enter an amount in rupees, such as 499.50.'],
      ['10.505', 'Enter an amount in rupees, such as 499.50.'],
      ['-5', 'Enter an amount in rupees, such as 499.50.'],
      ['1e3', 'Enter an amount in rupees, such as 499.50.'],
    ]) {
      await user.clear(amount)
      if (typed) await user.type(amount, typed)
      await user.click(within(d).getByRole('button', { name: /^Record/ }))
      expect(await within(d).findByText(says!)).toBeInTheDocument()
    }
    expect(collected).toHaveLength(0)
    await user.click(within(d).getByRole('button', { name: 'Close' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())

    await user.click(screen.getByRole('link', { name: 'Back to Orders' }))
    await user.click(await screen.findByRole('tab', { name: 'Delivered' }))
    await user.click(await screen.findByRole('link', { name: 'SZ-1043' }))
    await heading('SZ-1043')
    const refunded = watch('refund')
    await user.click(screen.getByRole('button', { name: 'Refund' }))
    d = await dialog('Refund SZ-1043')
    const refundAmount = within(d).getByRole('textbox', { name: 'Amount' })
    await user.type(within(d).getByRole('textbox', { name: 'Reason' }), 'Damaged.')
    for (const [typed, says] of [
      ['1050.01', 'The most that can be refunded is ₹1,050, the order’s total.'],
      ['0', 'Enter an amount above ₹0.'],
    ]) {
      await user.clear(refundAmount)
      await user.type(refundAmount, typed!)
      await user.click(within(d).getByRole('button', { name: /^(?:Refund|Send refund)/ }))
      expect(await within(d).findByText(says!)).toBeInTheDocument()
    }
    expect(refunded).toHaveLength(0)
  })

  it('sends one refund for a double click or a held Enter', async () => {
    const { user } = await openOrder(ORDER_IDS.paid, 'SZ-1043')
    const refunded = watch('refund')
    await user.click(screen.getByRole('button', { name: 'Refund' }))
    const d = await dialog('Refund SZ-1043')
    await user.type(within(d).getByRole('textbox', { name: 'Reason' }), 'Damaged.')
    const send = within(d).getByRole('button', { name: 'Refund ₹1,050' })
    fireEvent.click(send, { detail: 1 })
    fireEvent.click(send, { detail: 2 })
    fireEvent.submit(send.closest('form')!)
    fireEvent.submit(send.closest('form')!)
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(refunded).toHaveLength(1)
  })

  it('retries a refund under the same key, and gives a new dialog a new one', async () => {
    server.use(http.post('*/v1/admin/orders/:id/refund', () => serviceDown('We could not reach the store system. Nothing was changed. Try again.'), { once: true }))
    const { user } = await openOrder(ORDER_IDS.paid, 'SZ-1043')
    const refunded = watch('refund')
    await user.click(screen.getByRole('button', { name: 'Refund' }))
    let d = await dialog('Refund SZ-1043')
    await user.type(within(d).getByRole('textbox', { name: 'Reason' }), 'Damaged.')
    await user.click(within(d).getByRole('button', { name: 'Refund ₹1,050' }))
    expect(await within(d).findByRole('alert')).toHaveTextContent('Nothing was changed')
    expect(within(d).getByRole('textbox', { name: 'Reason' })).toHaveValue('Damaged.')
    await waitFor(() => expect(within(d).getByRole('button', { name: 'Refund ₹1,050' })).toBeEnabled())
    await user.click(within(d).getByRole('button', { name: 'Refund ₹1,050' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(refunded).toHaveLength(2)
    expect(refunded[0]!.key).toBe(refunded[1]!.key)

    // Another dialog, another key.
    server.use(http.post('*/v1/admin/orders/:id/refund', () => serviceDown('We could not reach the store system. Nothing was changed. Try again.')))
    await user.click(screen.getByRole('link', { name: 'Back to Orders' }))
    await user.click(await screen.findByRole('tab', { name: 'Cancelled' }))
    await user.click(await screen.findByRole('link', { name: 'SZ-1042' }))
    await heading('SZ-1042')
    await user.click(screen.getByRole('button', { name: 'Refund' }))
    d = await dialog('Refund SZ-1042')
    await user.type(within(d).getByRole('textbox', { name: 'Reason' }), 'Cancelled.')
    await user.click(within(d).getByRole('button', { name: 'Refund ₹1,050' }))
    await within(d).findByRole('alert')
    expect(refunded[2]!.key).not.toBe(refunded[0]!.key)
  })

  it('locks a refund that may have been made, and sends it again only as it was', async () => {
    const { user, db } = await openOrder(ORDER_IDS.paid, 'SZ-1043')
    const refunded = watch('refund')
    // Core took it and the answer was lost.
    server.use(
      http.post(
        '*/v1/admin/orders/:id/refund',
        async ({ request }) => {
          const body = (await request.clone().json()) as { amount_paise: number; reason: string }
          orderOf(db, ORDER_IDS.paid).refunds.push({ key: request.headers.get('Idempotency-Key')!, ...body, state: 'unconfirmed', requested_at: '2026-11-21T09:00:00Z' })
          return serviceDown(UNCONFIRMED)
        },
        { once: true },
      ),
    )
    await user.click(screen.getByRole('button', { name: 'Refund' }))
    let d = await dialog('Refund SZ-1043')
    await user.clear(within(d).getByRole('textbox', { name: 'Amount' }))
    await user.type(within(d).getByRole('textbox', { name: 'Amount' }), '200')
    await user.type(within(d).getByRole('textbox', { name: 'Reason' }), 'Damaged.')
    await user.click(within(d).getByRole('button', { name: 'Refund ₹200' }))
    expect(await within(d).findByRole('alert')).toHaveTextContent('It may have been saved')
    await waitFor(() => expect(within(d).getByRole('textbox', { name: 'Amount' })).toHaveAttribute('readonly'))
    expect(within(d).getByRole('textbox', { name: 'Reason' })).toHaveAttribute('readonly')
    await user.click(within(d).getByRole('button', { name: 'Close' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())

    // The page says so, and the next dialog (or the next admin's) sends that same refund.
    expect(await screen.findByText(/A refund of ₹200 was asked for and is not confirmed/)).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Retry refund' }))
    d = await dialog('Refund SZ-1043')
    expect(within(d).getByRole('textbox', { name: 'Amount' })).toHaveValue('200')
    expect(within(d).getByRole('textbox', { name: 'Reason' })).toHaveValue('Damaged.')
    expect(within(d).getByRole('textbox', { name: 'Amount' })).toHaveAttribute('readonly')
    await user.click(within(d).getByRole('button', { name: 'Refund ₹200' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(refunded).toHaveLength(2)
    expect(refunded[1]).toEqual(refunded[0])
  })

  it('tells the second admin, and reads the order again', async () => {
    const { user, db } = await openOrder(ORDER_IDS.paid, 'SZ-1043')
    await user.click(screen.getByRole('button', { name: 'Refund' }))
    const d = await dialog('Refund SZ-1043')
    await user.type(within(d).getByRole('textbox', { name: 'Reason' }), 'Damaged.')
    orderOf(db, ORDER_IDS.paid).refunds.push({ key: crypto.randomUUID(), amount_paise: 105_000, reason: 'Another admin', state: 'accepted', requested_at: '2026-11-21T09:00:00Z' })
    await user.click(within(d).getByRole('button', { name: 'Refund ₹1,050' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(await screen.findByRole('alert')).toHaveTextContent('A refund was already sent for this order.')
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Refund' })).not.toBeInTheDocument())
    expect(screen.getByText(/A refund of ₹1,050 was sent/)).toBeInTheDocument()
  })

  // Core refunds a paid order it cancels, and the copy says `paid` until it reports that.
  it('warns that a cancelled order may already be refunding, and says no such thing of a delivered one', async () => {
    const warning = /the store system starts its refund/
    const { user, router } = await openOrder(ORDER_IDS.cancelled, 'SZ-1042')
    await user.click(screen.getByRole('button', { name: 'Refund' }))
    let d = await dialog('Refund SZ-1042')
    expect(d).toHaveAccessibleDescription(warning)
    await user.click(within(d).getByRole('button', { name: 'Close' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    await act(() => router.navigate(`/orders/${ORDER_IDS.paid}`))
    await heading('SZ-1043')
    await user.click(screen.getByRole('button', { name: 'Refund' }))
    d = await dialog('Refund SZ-1043')
    expect(d).not.toHaveTextContent(warning)
  })

  // The copy says `pending` until Core's event: the record is what says the money is in.
  it('shows a recorded payment and does not offer to record it again', async () => {
    const view = renderModule({ route: '/orders' })
    orderOf(view.db, ORDER_IDS.unpaid).collections.push({ key: crypto.randomUUID(), amount_paise: 105_000, reference: 'UTR 5150', state: 'accepted', requested_at: '2026-11-21T09:00:00Z' })
    await act(() => view.router.navigate(`/orders/${ORDER_IDS.unpaid}`))
    await heading('SZ-1044')
    expect(region('Money')).toHaveTextContent('UTR 5150')
    expect(screen.queryByRole('button', { name: 'Payment collected' })).not.toBeInTheDocument()
  })

  it('stops saying the payment status will change once the money has gone back', async () => {
    const view = renderModule({ route: '/orders' })
    const order = orderOf(view.db, ORDER_IDS.unpaid)
    order.payment_status = 'refunded'
    order.refunds.push({ key: crypto.randomUUID(), amount_paise: 50_000, reason: 'Arrived damaged.', state: 'accepted', requested_at: '2026-11-21T09:00:00Z' })
    await act(() => view.router.navigate(`/orders/${ORDER_IDS.unpaid}`))
    await heading('SZ-1044')
    expect(screen.getByText('A refund of ₹500 was sent.')).toBeInTheDocument()
    expect(screen.queryByText(/payment status changes/)).not.toBeInTheDocument()
  })

  it('locks a payment that may have been recorded, and sends it again only as it was', async () => {
    const { user, db } = await openOrder(ORDER_IDS.unpaid, 'SZ-1044')
    const collected = watch('payment-collected')
    server.use(
      http.post(
        '*/v1/admin/orders/:id/payment-collected',
        async ({ request }) => {
          const body = (await request.clone().json()) as { amount_paise: number; reference: string }
          orderOf(db, ORDER_IDS.unpaid).collections.push({ key: request.headers.get('Idempotency-Key')!, ...body, state: 'unconfirmed', requested_at: '2026-11-21T09:00:00Z' })
          return serviceDown(UNCONFIRMED)
        },
        { once: true },
      ),
    )
    await user.click(screen.getByRole('button', { name: 'Payment collected' }))
    let d = await dialog('Record payment for SZ-1044')
    await user.type(within(d).getByRole('textbox', { name: 'Remittance or UTR number' }), 'UTR 7')
    await user.click(within(d).getByRole('button', { name: 'Record ₹1,050' }))
    expect(await within(d).findByRole('alert')).toHaveTextContent('It may have been saved')
    await waitFor(() => expect(within(d).getByRole('textbox', { name: 'Remittance or UTR number' })).toHaveAttribute('readonly'))
    await user.click(within(d).getByRole('button', { name: 'Close' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())

    expect(await screen.findByText(/A payment of ₹1,050 with reference UTR 7 was recorded and is not confirmed/)).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Retry payment record' }))
    d = await dialog('Record payment for SZ-1044')
    expect(within(d).getByRole('textbox', { name: 'Remittance or UTR number' })).toHaveValue('UTR 7')
    expect(d).toHaveAccessibleDescription(/may already have been recorded/)
    await user.click(within(d).getByRole('button', { name: 'Record ₹1,050' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(collected).toHaveLength(2)
    expect(collected[1]).toEqual(collected[0])
  })

  it('tells the second admin a payment was already recorded', async () => {
    const { user, db } = await openOrder(ORDER_IDS.unpaid, 'SZ-1044')
    await user.click(screen.getByRole('button', { name: 'Payment collected' }))
    const d = await dialog('Record payment for SZ-1044')
    await user.type(within(d).getByRole('textbox', { name: 'Remittance or UTR number' }), 'UTR 2')
    orderOf(db, ORDER_IDS.unpaid).collections.push({ key: crypto.randomUUID(), amount_paise: 105_000, reference: 'UTR 1', state: 'accepted', requested_at: '2026-11-21T09:00:00Z' })
    await user.click(within(d).getByRole('button', { name: 'Record ₹1,050' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(await screen.findByRole('alert')).toHaveTextContent('A payment was already recorded for this order.')
    await waitFor(() => expect(region('Money')).toHaveTextContent('UTR 1'))
  })

  it('offers no retry for a payment record whose key was not kept', () => {
    const collection = { state: 'unconfirmed', amount_paise: 105_000, reference: 'UTR 1', idempotency_key: null, requested_at: '2026-11-21T09:00:00Z' } as const
    const order = { status: 'delivered', payment_status: 'pending', payment_method: 'cod', refund: null, collection } as unknown as M.Order
    expect(actionsFor(order)).toEqual([])
    expect(actionsFor({ ...order, collection: { ...collection, idempotency_key: crypto.randomUUID() } })).toEqual([{ kind: 'collected', label: 'Retry payment record' }])
  })

  it('offers no retry for a refund whose key was not kept', () => {
    const refund = { state: 'unconfirmed', amount_paise: 500, reason: 'Damaged.', idempotency_key: null, requested_at: '2026-11-21T09:00:00Z' } as const
    const order = { status: 'cancelled', payment_status: 'paid', payment_method: 'online', refund } as unknown as M.Order
    expect(actionsFor(order)).toEqual([])
    expect(actionsFor({ ...order, refund: { ...refund, idempotency_key: crypto.randomUUID() } })).toEqual([{ kind: 'refund', label: 'Retry refund' }])
  })

  it('says an unanswered action may have been saved', async () => {
    server.use(http.post('*/v1/admin/orders/:id/deliver', () => HttpResponse.error()))
    const { user } = await openOrder(ORDER_IDS.shipped, 'SZ-1045')
    await user.click(screen.getByRole('button', { name: 'Mark delivered' }))
    const d = await dialog('Mark SZ-1045 delivered')
    await user.click(within(d).getByRole('button', { name: 'Mark delivered' }))
    expect(await within(d).findByRole('alert')).toHaveTextContent('This may have been saved. Refresh before trying again.')
    await waitFor(() => expect(within(d).getByRole('button', { name: 'Mark delivered' })).toBeEnabled())
  })

  it('does not wait silently when offline', async () => {
    const { user } = await openOrder(ORDER_IDS.shipped, 'SZ-1045')
    server.use(http.post('*/v1/admin/orders/:id/deliver', () => HttpResponse.error()))
    await user.click(screen.getByRole('button', { name: 'Mark delivered' }))
    const d = await dialog('Mark SZ-1045 delivered')
    onlineManager.setOnline(false)
    onTestFinished(() => onlineManager.setOnline(true))
    await user.click(within(d).getByRole('button', { name: 'Mark delivered' }))
    expect(await within(d).findByRole('alert')).toHaveTextContent('This may have been saved')
  })

  it.each([
    [409, 'invalid_transition', 'The order can no longer be changed this way. Reload it.'],
    [403, 'forbidden', 'Your role does not allow this.'],
  ])('closes the dialog on a %s and says why on the page', async (status, code, message) => {
    server.use(http.post('*/v1/admin/orders/:id/deliver', () => HttpResponse.json({ error: { code, message, request_id: 'r' } }, { status })))
    const { user } = await openOrder(ORDER_IDS.shipped, 'SZ-1045')
    await user.click(screen.getByRole('button', { name: 'Mark delivered' }))
    const d = await dialog('Mark SZ-1045 delivered')
    await user.click(within(d).getByRole('button', { name: 'Mark delivered' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(await screen.findByRole('alert')).toHaveTextContent(message)
  })

  it('shows what Core answered while the copy has not caught up', async () => {
    const { user, db } = await openOrder(ORDER_IDS.shipped, 'SZ-1045')
    // The copy changes only when Core's event arrives.
    server.use(http.post('*/v1/admin/orders/:id/deliver', () => HttpResponse.json({ id: ORDER_IDS.shipped, status: 'delivered', payment_status: 'pending', version: orderOf(db, ORDER_IDS.shipped).version + 1 })))
    await user.click(screen.getByRole('button', { name: 'Mark delivered' }))
    const d = await dialog('Mark SZ-1045 delivered')
    await user.click(within(d).getByRole('button', { name: 'Mark delivered' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(screen.queryByRole('button', { name: 'Mark delivered' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Payment collected' })).toBeInTheDocument()
    expect(screen.getByRole('status', { name: 'Done' })).toHaveTextContent('The order list updates in a moment.')
  })

  // A payment does not have to move the order's version: the event for it carries its own.
  it('shows the payment Core recorded at once, and offers the refund when the copy has it', async () => {
    const { user, db } = await openOrder(ORDER_IDS.unpaid, 'SZ-1044')
    const order = orderOf(db, ORDER_IDS.unpaid)
    server.use(
      http.post('*/v1/admin/orders/:id/payment-collected', async ({ request }) => {
        const body = (await request.clone().json()) as { amount_paise: number; reference: string }
        order.collections.push({ key: request.headers.get('Idempotency-Key')!, ...body, state: 'accepted', requested_at: '2026-11-21T09:00:00Z' })
        return HttpResponse.json({ id: order.id, status: order.status, payment_status: 'paid', version: order.version })
      }),
    )
    await user.click(screen.getByRole('button', { name: 'Payment collected' }))
    const d = await dialog('Record payment for SZ-1044')
    await user.type(within(d).getByRole('textbox', { name: 'Remittance or UTR number' }), 'UTR 3')
    await user.click(within(d).getByRole('button', { name: 'Record ₹1,050' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(region('Money')).toHaveTextContent('Payment statusPaid')
    // vendor-api refuses a refund until its copy shows the money.
    expect(screen.queryByRole('button', { name: 'Refund' })).not.toBeInTheDocument()
    order.payment_status = 'paid'
    expect(await screen.findByRole('button', { name: 'Refund' }, { timeout: 12_000 })).toBeInTheDocument()
  })

  it('reads the history again when the copy catches up', async () => {
    const { user, db } = await openOrder(ORDER_IDS.shipped, 'SZ-1045')
    const order = orderOf(db, ORDER_IDS.shipped)
    const version = order.version + 1
    server.use(http.post('*/v1/admin/orders/:id/deliver', () => HttpResponse.json({ id: order.id, status: 'delivered', payment_status: 'pending', version })))
    await user.click(screen.getByRole('button', { name: 'Mark delivered' }))
    const d = await dialog('Mark SZ-1045 delivered')
    await user.click(within(d).getByRole('button', { name: 'Mark delivered' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    // Core's event arrives after the page has read the order and its history again.
    order.status = 'delivered'
    order.version = version
    order.history.push({ status: 'delivered', at: '2026-11-21T09:00:00Z', reason: null })
    await waitFor(() => expect(within(region('History')).getByText('Delivered')).toBeInTheDocument(), { timeout: 12_000 })
  })

  it('puts the keyboard on the outcome when the pressed button has gone', async () => {
    const { user } = await openOrder(ORDER_IDS.shipped, 'SZ-1045')
    await user.click(screen.getByRole('button', { name: 'Mark delivered' }))
    const d = await dialog('Mark SZ-1045 delivered')
    await user.click(within(d).getByRole('button', { name: 'Mark delivered' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    await waitFor(() => expect(document.activeElement).not.toBe(document.body))
    expect(document.activeElement).toContainElement(screen.getByRole('status', { name: 'Done' }))
  })
})
