import { VENDOR_IDS } from '@shazlo/mock-vendor-api'
import { onlineManager } from '@tanstack/react-query'
import { act, createEvent, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { describe, expect, it, onTestFinished } from 'vitest'
import { renderModule } from '../../test/render'
import { rateErrors } from '../../copy/vendors'
import { server } from '../../test/server'

// Commission is per brand, with no default rate: the card on A-09 for approved brands, and the
// rate asked for when approving an application.

async function open(id: string, name: string) {
  const view = renderModule({ route: `/vendors/${id}` })
  await screen.findByRole('heading', { level: 1, name }, { timeout: 10_000 })
  return view
}

const card = () => screen.getByRole('region', { name: 'Commission' })
const vendorOf = (db: ReturnType<typeof renderModule>['db'], id: string) => db.vendors.find((v) => v.id === id)!

describe('A-09 Commission card', { timeout: 30_000 }, () => {
  it('shows a waiting proposal and approves it', async () => {
    const { user, db, shell } = await open(VENDOR_IDS.indigo, 'Indigo Loom')
    const c = card()
    expect(within(c).getByText('Rate to review')).toHaveAttribute('data-status', 'pending')
    expect(within(c).getByText('Indigo Loom proposed 10%.')).toBeInTheDocument()
    expect(within(c).getByText('Now 12% of each sale.')).toBeInTheDocument()
    expect(within(c).getByRole('button', { name: 'Send back' })).toBeInTheDocument()
    expect(within(c).getByRole('button', { name: 'Set a different rate' })).toBeInTheDocument()
    const events = db.outbox.length

    await user.click(within(c).getByRole('button', { name: 'Approve 10%' }))
    expect(await screen.findByText('Agreed 10% with Indigo Loom. They see it in their store details.')).toBeInTheDocument()
    const indigo = vendorOf(db, VENDOR_IDS.indigo)
    expect(indigo.commission).toMatchObject({ state: 'agreed', agreed_bps: 1000, proposed_bps: null })
    expect(indigo.history[0]).toMatchObject({ event: 'commission_approved', by: 'Priya Mehta', note: '10% (was 12%)' })
    // vendor-api sends the app no event for a commission rate.
    expect(db.outbox).toHaveLength(events)
    expect(shell.toasts()).toContainEqual({ level: 'success', message: 'Agreed 10% with Indigo Loom' })

    await waitFor(() => expect(within(card()).getByText('10%')).toBeInTheDocument())
    expect(within(card()).getByText('of each sale')).toBeInTheDocument()
    expect(within(card()).getByRole('button', { name: 'Change rate' })).toBeInTheDocument()
    expect(within(card()).queryByRole('button', { name: /^Approve/ })).not.toBeInTheDocument()
  })

  it('sends a proposal back only with a note', async () => {
    const { user, db } = await open(VENDOR_IDS.indigo, 'Indigo Loom')
    await user.click(within(card()).getByRole('button', { name: 'Send back' }))
    const dialog = await screen.findByRole('dialog', { name: 'Send back Indigo Loom’s proposed rate' })
    expect(within(dialog).getByText('The brand sees your note and can propose again. Their rate stays 12% until you agree a new one.')).toBeInTheDocument()
    await user.click(within(dialog).getByRole('button', { name: 'Send back' }))
    expect(await within(dialog).findByText('Write at least 10 characters.')).toBeInTheDocument()
    expect(vendorOf(db, VENDOR_IDS.indigo).commission.state).toBe('proposed')

    const note = 'We can do 10% once you move to Shazlo delivery.'
    await user.type(within(dialog).getByRole('textbox', { name: 'Note to the brand' }), note)
    await user.click(within(dialog).getByRole('button', { name: 'Send back' }))
    expect(await screen.findByText('Sent back Indigo Loom’s proposed rate. Arjun Mehta sees your note in their store details.')).toBeInTheDocument()
    const indigo = vendorOf(db, VENDOR_IDS.indigo)
    expect(indigo.commission).toMatchObject({ state: 'sent_back', agreed_bps: 1200, proposed_bps: 1000, note })
    expect(indigo.history[0]).toMatchObject({ event: 'commission_sent_back', note })

    await waitFor(() => expect(within(card()).getByText('Sent back: waiting for the brand.')).toBeInTheDocument())
    expect(within(card()).getByText(note)).toBeInTheDocument()
    expect(within(card()).getByText('They proposed 10%.')).toBeInTheDocument()
  })

  it('takes a note as long as the brand’s store details can show, and no longer', async () => {
    const { user, db } = await open(VENDOR_IDS.indigo, 'Indigo Loom')
    await user.click(within(card()).getByRole('button', { name: 'Send back' }))
    const dialog = await screen.findByRole('dialog', { name: 'Send back Indigo Loom’s proposed rate' })
    await user.click(within(dialog).getByRole('textbox', { name: 'Note to the brand' }))
    await user.paste('a'.repeat(601))
    await user.click(within(dialog).getByRole('button', { name: 'Send back' }))
    expect(await within(dialog).findByText('Keep it to 600 characters.')).toBeInTheDocument()
    expect(vendorOf(db, VENDOR_IDS.indigo).commission.state).toBe('proposed')
  })

  it('shows a rate that was sent back as waiting for the brand', async () => {
    await open(VENDOR_IDS.sutra, 'Sutra Collective')
    const c = card()
    expect(within(c).getByText('Sent back', { selector: '[data-status]' })).toBeInTheDocument()
    expect(within(c).getByText('Sent back: waiting for the brand.')).toBeInTheDocument()
    expect(within(c).getByText('They proposed 8%.')).toBeInTheDocument()
    expect(within(c).getByText('Now 15% of each sale.')).toBeInTheDocument()
    expect(within(c).getByText(/^We cannot go to 8% for handloom sarees yet\./)).toBeInTheDocument()
    expect(within(c).queryByRole('button', { name: /^Approve/ })).not.toBeInTheDocument()
    expect(within(c).queryByRole('button', { name: 'Send back' })).not.toBeInTheDocument()
  })

  it('says so when the application was rejected before the rate was saved', async () => {
    const { user, db } = await open(VENDOR_IDS.kesariya, 'Kesariya Prints')
    await user.click(within(card()).getByRole('button', { name: 'Set rate' }))
    const dialog = await screen.findByRole('dialog', { name: 'Set the commission for Kesariya Prints' })
    await user.type(within(dialog).getByRole('textbox', { name: 'Commission' }), '12')
    vendorOf(db, VENDOR_IDS.kesariya).status = 'rejected'
    await user.click(within(dialog).getByRole('button', { name: 'Save rate' }))

    // vendor-api's `vendor_not_eligible` keeps its own message.
    expect(await screen.findByText('This application was rejected: there is no rate to agree.')).toBeInTheDocument()
    expect(vendorOf(db, VENDOR_IDS.kesariya).commission.agreed_bps).toBeNull()
    // The page reads the vendor again: a rejected brand has no commission card to act on.
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Commission', hidden: true })).not.toBeInTheDocument())
  })

  it('sets a rate for a brand with none, with an optional note', async () => {
    const { user, db } = await open(VENDOR_IDS.kesariya, 'Kesariya Prints')
    expect(within(card()).getByText('Not agreed yet. The brand has not proposed a rate.')).toBeInTheDocument()
    const events = db.outbox.length
    await user.click(within(card()).getByRole('button', { name: 'Set rate' }))
    const dialog = await screen.findByRole('dialog', { name: 'Set the commission for Kesariya Prints' })
    const rate = within(dialog).getByRole('textbox', { name: 'Commission' })
    expect(rate).toHaveValue('')
    expect(rate).toHaveAttribute('inputmode', 'decimal')

    await user.click(within(dialog).getByRole('button', { name: 'Save rate' }))
    expect(await within(dialog).findByText('Enter the commission, like 12.')).toBeInTheDocument()
    await user.type(rate, '50')
    await user.click(within(dialog).getByRole('button', { name: 'Save rate' }))
    expect(await within(dialog).findByText('Enter a commission from 0% to 40%, with up to 2 decimals.')).toBeInTheDocument()
    await user.clear(rate)
    await user.type(rate, '12.5')
    await user.type(within(dialog).getByRole('textbox', { name: 'Note to the brand (optional)' }), 'Agreed on the call with Meera.')
    await user.click(within(dialog).getByRole('button', { name: 'Save rate' }))

    expect(await screen.findByText('Kesariya Prints’s commission is now 12.5% of each sale.')).toBeInTheDocument()
    const kesariya = vendorOf(db, VENDOR_IDS.kesariya)
    expect(kesariya.commission).toMatchObject({ state: 'agreed', agreed_bps: 1250, note: 'Agreed on the call with Meera.' })
    expect(kesariya.history[0]).toMatchObject({ event: 'commission_set', note: '12.5% · Agreed on the call with Meera.' })
    expect(db.outbox).toHaveLength(events)
    await waitFor(() => expect(within(card()).getByText('12.5%')).toBeInTheDocument())
    expect(within(card()).getByText('Agreed on the call with Meera.')).toBeInTheDocument()
  })

  it('sets a different rate instead of the proposal, which closes it', async () => {
    const { user, db } = await open(VENDOR_IDS.rangrez, 'Rangrez Studio')
    await user.click(within(card()).getByRole('button', { name: 'Set a different rate' }))
    const dialog = await screen.findByRole('dialog', { name: 'Change the commission for Rangrez Studio' })
    const rate = within(dialog).getByRole('textbox', { name: 'Commission' })
    expect(rate).toHaveValue('15')
    await user.clear(rate)
    await user.type(rate, '13')
    await user.click(within(dialog).getByRole('button', { name: 'Save rate' }))
    expect(await screen.findByText('Rangrez Studio’s commission is now 13% of each sale.')).toBeInTheDocument()
    expect(vendorOf(db, VENDOR_IDS.rangrez).commission).toMatchObject({ state: 'agreed', agreed_bps: 1300, proposed_bps: null, note: null })
    expect(vendorOf(db, VENDOR_IDS.rangrez).history[0]).toMatchObject({ event: 'commission_set', note: '13% (was 15%)' })
  })

  it('changes an agreed rate', async () => {
    const { user, db } = await open(VENDOR_IDS.kalki, 'Kalki Studio')
    expect(within(card()).getByText('12%')).toBeInTheDocument()
    await user.click(within(card()).getByRole('button', { name: 'Change rate' }))
    const dialog = await screen.findByRole('dialog', { name: 'Change the commission for Kalki Studio' })
    await user.clear(within(dialog).getByRole('textbox', { name: 'Commission' }))
    await user.type(within(dialog).getByRole('textbox', { name: 'Commission' }), '14')
    await user.click(within(dialog).getByRole('button', { name: 'Save rate' }))
    await waitFor(() => expect(vendorOf(db, VENDOR_IDS.kalki).commission.agreed_bps).toBe(1400))
    await waitFor(() => expect(within(card()).getByText('14%')).toBeInTheDocument())
  })

  it('shows a failed approval in an error banner', async () => {
    server.use(http.post('*/v1/admin/vendors/:id/commission/approve', () => HttpResponse.json({ error: { code: 'no_proposal', message: 'There is no proposed rate waiting.', request_id: 'r' } }, { status: 409 })))
    const { user } = await open(VENDOR_IDS.indigo, 'Indigo Loom')
    await user.click(within(card()).getByRole('button', { name: 'Approve 10%' }))
    const alert = await screen.findByRole('alert')
    expect(within(alert).getByText('There is no proposed rate waiting.')).toBeInTheDocument()
  })

  it('sends one approval for two clicks that land before it redraws, and none for a held Enter', async () => {
    let sent = 0
    server.use(http.post('*/v1/admin/vendors/:id/commission/approve', () => void (sent += 1)))
    await open(VENDOR_IDS.indigo, 'Indigo Loom')
    const button = within(card()).getByRole('button', { name: 'Approve 10%' })
    const held = createEvent.keyDown(button, { key: 'Enter', repeat: true })
    fireEvent(button, held)
    expect(held.defaultPrevented).toBe(true)
    act(() => {
      button.click()
      button.click()
    })
    expect(await screen.findByText('Agreed 10% with Indigo Loom. They see it in their store details.')).toBeInTheDocument()
    expect(sent).toBe(1)
    expect(screen.queryByText('That did not go through')).not.toBeInTheDocument()
  })

  it.each([
    ['a server error', () => HttpResponse.json({ error: { code: 'internal_error', message: 'Something went wrong on our side. Try again in a moment.', request_id: 'r' } }, { status: 500 })],
    ['a dropped connection', () => HttpResponse.error()],
  ])('keeps the note in the dialog after %s, and sends it on the next try', async (_, answer) => {
    server.use(http.post('*/v1/admin/vendors/:id/commission/send-back', answer, { once: true }))
    const { user, db } = await open(VENDOR_IDS.indigo, 'Indigo Loom')
    await user.click(within(card()).getByRole('button', { name: 'Send back' }))
    const dialog = await screen.findByRole('dialog', { name: 'Send back Indigo Loom’s proposed rate' })
    const note = 'We can do 10% once you move to Shazlo delivery.'
    await user.type(within(dialog).getByRole('textbox', { name: 'Note to the brand' }), note)
    await user.click(within(dialog).getByRole('button', { name: 'Send back' }))
    expect(await within(dialog).findByText('That did not go through')).toBeInTheDocument()
    expect(within(dialog).getByRole('textbox', { name: 'Note to the brand' })).toHaveValue(note)
    expect(within(dialog).getByRole('button', { name: 'Send back' })).toHaveFocus()
    expect(vendorOf(db, VENDOR_IDS.indigo).commission.state).toBe('proposed')

    await user.click(within(dialog).getByRole('button', { name: 'Send back' }))
    expect(await screen.findByText('Sent back Indigo Loom’s proposed rate. Arjun Mehta sees your note in their store details.')).toBeInTheDocument()
    expect(vendorOf(db, VENDOR_IDS.indigo).commission).toMatchObject({ state: 'sent_back', note })
  })

  it('keeps the typed rate in the dialog after a server error', async () => {
    server.use(http.post('*/v1/admin/vendors/:id/commission/set', () => new HttpResponse(null, { status: 503 }), { once: true }))
    const { user, db } = await open(VENDOR_IDS.kesariya, 'Kesariya Prints')
    await user.click(within(card()).getByRole('button', { name: 'Set rate' }))
    const dialog = await screen.findByRole('dialog')
    await user.type(within(dialog).getByRole('textbox', { name: 'Commission' }), '12.5')
    await user.click(within(dialog).getByRole('button', { name: 'Save rate' }))
    expect(await within(dialog).findByText('That did not go through')).toBeInTheDocument()
    expect(within(dialog).getByRole('textbox', { name: 'Commission' })).toHaveValue('12.5')
    await user.click(within(dialog).getByRole('button', { name: 'Save rate' }))
    await waitFor(() => expect(vendorOf(db, VENDOR_IDS.kesariya).commission).toMatchObject({ state: 'agreed', agreed_bps: 1250 }))
  })

  it('says so at once when offline, and never sends the decision later by itself', async () => {
    let sent = 0
    server.use(http.post('*/v1/admin/vendors/:id/commission/approve', () => { sent += 1; return HttpResponse.error() }, { once: true }))
    const { user, db } = await open(VENDOR_IDS.indigo, 'Indigo Loom')
    onTestFinished(() => onlineManager.setOnline(true))
    act(() => onlineManager.setOnline(false))
    await user.click(within(card()).getByRole('button', { name: 'Approve 10%' }))
    expect(await screen.findByText('That did not go through')).toBeInTheDocument()
    const before = sent
    act(() => onlineManager.setOnline(true))
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(sent).toBe(before)
    expect(vendorOf(db, VENDOR_IDS.indigo).commission.state).toBe('proposed')
  })

  it('approves the proposal the card shows, by naming it', async () => {
    const bodies: unknown[] = []
    // Removed even when the test fails, and only this one: other listeners stay.
    const listener = async ({ request }: { request: Request }) => {
      if (request.url.endsWith('/commission/approve')) bodies.push(await request.clone().json())
    }
    server.events.on('request:start', listener)
    onTestFinished(() => {
      server.events.removeListener('request:start', listener)
    })
    const { user } = await open(VENDOR_IDS.indigo, 'Indigo Loom')
    await user.click(within(card()).getByRole('button', { name: 'Approve 10%' }))
    await screen.findByText('Agreed 10% with Indigo Loom. They see it in their store details.')
    expect(bodies).toEqual([{ proposed_bps: 1000 }])
  })

  it('tells the reviewer when the brand changed its proposal while the card was open, and shows the new rate', async () => {
    const { user, db } = await open(VENDOR_IDS.indigo, 'Indigo Loom')
    expect(within(card()).getByText('Indigo Loom proposed 10%.')).toBeInTheDocument()
    vendorOf(db, VENDOR_IDS.indigo).commission = { ...vendorOf(db, VENDOR_IDS.indigo).commission, proposed_bps: 900 }
    await user.click(within(card()).getByRole('button', { name: 'Approve 10%' }))
    const alert = await screen.findByRole('alert')
    expect(within(alert).getByText('The brand changed its proposal. Reload to see the new rate.')).toBeInTheDocument()
    // Nothing was agreed, and the card read the vendor again: it now shows 9%.
    expect(vendorOf(db, VENDOR_IDS.indigo).commission).toMatchObject({ state: 'proposed', agreed_bps: 1200, proposed_bps: 900 })
    expect(await within(card()).findByText('Indigo Loom proposed 9%.')).toBeInTheDocument()
    expect(within(card()).getByRole('button', { name: 'Approve 9%' })).toBeInTheDocument()
  })

  it('refuses the second of two admins approving at once, and shows what the first agreed', async () => {
    const { user, db } = await open(VENDOR_IDS.indigo, 'Indigo Loom')
    // The other admin approves first.
    vendorOf(db, VENDOR_IDS.indigo).commission = { state: 'agreed', agreed_bps: 1000, proposed_bps: null, note: null, updated_at: new Date().toISOString() }
    await user.click(within(card()).getByRole('button', { name: 'Approve 10%' }))
    const alert = await screen.findByRole('alert')
    expect(within(alert).getByText('There is no proposed rate waiting.')).toBeInTheDocument()
    expect(await within(card()).findByText('10%')).toBeInTheDocument()
    expect(within(card()).queryByRole('button', { name: /^Approve/ })).not.toBeInTheDocument()
  })

  it.each([
    ['0', 0],
    ['40', 4000],
  ])('sets %s%% (the ends of the range)', async (typed, bps) => {
    const { user, db } = await open(VENDOR_IDS.kalki, 'Kalki Studio')
    await user.click(within(card()).getByRole('button', { name: 'Change rate' }))
    const dialog = await screen.findByRole('dialog', { name: 'Change the commission for Kalki Studio' })
    await user.clear(within(dialog).getByRole('textbox', { name: 'Commission' }))
    await user.type(within(dialog).getByRole('textbox', { name: 'Commission' }), typed)
    await user.click(within(dialog).getByRole('button', { name: 'Save rate' }))
    await waitFor(() => expect(vendorOf(db, VENDOR_IDS.kalki).commission.agreed_bps).toBe(bps))
    await waitFor(() => expect(within(card()).getByText(`${typed}%`)).toBeInTheDocument())
  })

  it('refuses a rate above 40% or with more than two decimals before asking vendor-api', async () => {
    const { user, db } = await open(VENDOR_IDS.kalki, 'Kalki Studio')
    await user.click(within(card()).getByRole('button', { name: 'Change rate' }))
    const dialog = await screen.findByRole('dialog', { name: 'Change the commission for Kalki Studio' })
    const rate = within(dialog).getByRole('textbox', { name: 'Commission' })
    for (const [typed, message] of [['40.1', 'Enter a commission from 0% to 40%, with up to 2 decimals.'], ['12.345', rateErrors.number]] as const) {
      await user.clear(rate)
      await user.type(rate, typed)
      await user.click(within(dialog).getByRole('button', { name: 'Save rate' }))
      expect(await within(dialog).findByText(message)).toBeInTheDocument()
    }
    expect(vendorOf(db, VENDOR_IDS.kalki).commission.agreed_bps).toBe(1200)
  })

  it('shows vendor-api’s own words for a rate it refuses (422 on commission_bps)', async () => {
    server.use(http.post('*/v1/admin/vendors/:id/commission/set', () => HttpResponse.json({ error: { code: 'rate_range', message: 'x', request_id: 'r', details: [{ loc: ['body', 'commission_bps'], msg: 'Enter a commission from 0% to 40%, with up to 2 decimals.', type: 'value_error' }] } }, { status: 422 })))
    const { user } = await open(VENDOR_IDS.kalki, 'Kalki Studio')
    await user.click(within(card()).getByRole('button', { name: 'Change rate' }))
    const dialog = await screen.findByRole('dialog', { name: 'Change the commission for Kalki Studio' })
    await user.clear(within(dialog).getByRole('textbox', { name: 'Commission' }))
    await user.type(within(dialog).getByRole('textbox', { name: 'Commission' }), '14')
    await user.click(within(dialog).getByRole('button', { name: 'Save rate' }))
    expect(await within(dialog).findByText('Enter a commission from 0% to 40%, with up to 2 decimals.')).toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: 'Save rate' })).toBeEnabled()
  })

  it('keeps the vendor when the answer is only the commission: the page still shows the same brand', async () => {
    const { user } = await open(VENDOR_IDS.indigo, 'Indigo Loom')
    await user.click(within(card()).getByRole('button', { name: 'Approve 10%' }))
    await screen.findByText('Agreed 10% with Indigo Loom. They see it in their store details.')
    expect(screen.getByRole('heading', { level: 1, name: 'Indigo Loom' })).toBeInTheDocument()
    expect(within(card()).getByText('10%')).toBeInTheDocument()
  })

  it('has no commission card for a rejected brand', async () => {
    await open(VENDOR_IDS.quick, 'QuickFashion Hub')
    expect(screen.queryByRole('region', { name: 'Commission' })).not.toBeInTheDocument()
  })
})

describe('A-09 Commission rules from vendor-api (#351)', { timeout: 30_000 }, () => {
  it('sets a rate within the rules Shazlo keeps in vendor-api: the highest rate and its decimals', async () => {
    const view = renderModule({ route: `/vendors/${VENDOR_IDS.kalki}` })
    view.db.commissionRules = { max_bps: 3000, step_bps: 10 }
    await screen.findByRole('heading', { level: 1, name: 'Kalki Studio' }, { timeout: 10_000 })
    const { user, db } = view
    await user.click(within(card()).getByRole('button', { name: 'Change rate' }))
    const dialog = await screen.findByRole('dialog', { name: 'Change the commission for Kalki Studio' })
    const rate = within(dialog).getByRole('textbox', { name: 'Commission' })
    expect(rate).toHaveAccessibleDescription('Shazlo’s share of each sale, from 0% to 30%, like 12 or 12.5, one decimal at most')
    for (const typed of ['12.25', '30.5']) {
      await user.clear(rate)
      await user.type(rate, typed)
      await user.click(within(dialog).getByRole('button', { name: 'Save rate' }))
      expect(await within(dialog).findByText('Enter a commission from 0% to 30%, with up to 1 decimal.')).toBeInTheDocument()
    }
    expect(vendorOf(db, VENDOR_IDS.kalki).commission.agreed_bps).toBe(1200)
    await user.clear(rate)
    await user.type(rate, '12.5')
    await user.click(within(dialog).getByRole('button', { name: 'Save rate' }))
    await waitFor(() => expect(vendorOf(db, VENDOR_IDS.kalki).commission.agreed_bps).toBe(1250))
  })

  it('offers no Approve for a proposal the rules no longer allow, and says why', async () => {
    const view = renderModule({ route: `/vendors/${VENDOR_IDS.indigo}` })
    view.db.commissionRules = { max_bps: 800, step_bps: 100 }
    await screen.findByRole('heading', { level: 1, name: 'Indigo Loom' }, { timeout: 10_000 })
    const c = card()
    expect(within(c).getByText('Today’s rules allow up to 8%, and not 10%. Send it back, or set a rate.')).toBeInTheDocument()
    expect(within(c).queryByRole('button', { name: /^Approve/ })).not.toBeInTheDocument()
    expect(within(c).getByRole('button', { name: 'Send back' })).toBeEnabled()
    expect(within(c).getByRole('button', { name: 'Set a different rate' })).toBeEnabled()
  })

  it('says a proposal has more decimals than the rules allow, not that it is too high', async () => {
    const view = renderModule({ route: `/vendors/${VENDOR_IDS.indigo}` })
    view.db.commissionRules = { max_bps: 4000, step_bps: 10 }
    vendorOf(view.db, VENDOR_IDS.indigo).commission.proposed_bps = 1225
    await screen.findByRole('heading', { level: 1, name: 'Indigo Loom' }, { timeout: 10_000 })
    const c = card()
    expect(within(c).getByText('Today’s rules allow 1 decimal at most, and not 12.25%. Send it back, or set a rate.')).toBeInTheDocument()
    expect(within(c).queryByText(/allow up to/)).not.toBeInTheDocument()
    expect(within(c).queryByRole('button', { name: /^Approve/ })).not.toBeInTheDocument()
  })

  it('says whole numbers only when the rules allow no decimals', async () => {
    const view = renderModule({ route: `/vendors/${VENDOR_IDS.indigo}` })
    view.db.commissionRules = { max_bps: 4000, step_bps: 100 }
    vendorOf(view.db, VENDOR_IDS.indigo).commission.proposed_bps = 1250
    await screen.findByRole('heading', { level: 1, name: 'Indigo Loom' }, { timeout: 10_000 })
    expect(within(card()).getByText('Today’s rules allow whole numbers only, and not 12.5%. Send it back, or set a rate.')).toBeInTheDocument()
  })

  it('says why an approval was refused when the rules changed after the page was read, and reads them again', async () => {
    const { user, db } = await open(VENDOR_IDS.indigo, 'Indigo Loom')
    db.commissionRules = { max_bps: 800, step_bps: 100 }
    await user.click(within(card()).getByRole('button', { name: 'Approve 10%' }))
    expect(await within(card()).findByText('Today’s rules allow up to 8%, and not 10%. Send it back, or set a rate.')).toBeInTheDocument()
    expect(within(card()).queryByRole('button', { name: /^Approve/ })).not.toBeInTheDocument()
    expect(screen.queryByText('Request validation failed')).not.toBeInTheDocument()
    expect(vendorOf(db, VENDOR_IDS.indigo).commission.state).toBe('proposed')
  })

  it('marks a prefilled proposal the rules no longer allow on the approval field', async () => {
    const view = renderModule({ route: `/vendors/${VENDOR_IDS.saanjh}` })
    view.db.commissionRules = { max_bps: 800, step_bps: 100 }
    await screen.findByRole('heading', { level: 1, name: 'Saanjh Label' }, { timeout: 10_000 })
    const rate = within(screen.getByRole('region', { name: 'Approval settings' })).getByRole('textbox', { name: 'Commission' })
    await waitFor(() => expect(rate).toHaveAttribute('aria-invalid', 'true'))
  })

  it('still shows an agreed rate the rules no longer allow', async () => {
    const view = renderModule({ route: `/vendors/${VENDOR_IDS.kalki}` })
    view.db.commissionRules = { max_bps: 1000, step_bps: 100 }
    await screen.findByRole('heading', { level: 1, name: 'Kalki Studio' }, { timeout: 10_000 })
    expect(within(card()).getByText('12%')).toBeInTheDocument()
  })
})

describe('A-09 Approving an application asks for the rate', { timeout: 30_000 }, () => {
  it('starts from the brand’s proposal', async () => {
    const { user, db } = await open(VENDOR_IDS.saanjh, 'Saanjh Label')
    const approval = screen.getByRole('region', { name: 'Approval settings' })
    const rate = within(approval).getByRole('textbox', { name: 'Commission' })
    expect(rate).toHaveValue('10')
    expect(rate).toHaveAccessibleDescription('The brand proposed 10%. Change it if you agreed a different rate. From 0% to 40%, with up to 2 decimals.')
    expect(screen.queryByRole('region', { name: 'Commission' })).not.toBeInTheDocument()

    await user.click(within(approval).getByRole('checkbox', { name: 'Vendor agreement signed (offline)' }))
    await user.click(screen.getByRole('button', { name: 'Approve vendor' }))
    expect(await screen.findByText(/^Approved Saanjh Label\./)).toBeInTheDocument()
    expect(vendorOf(db, VENDOR_IDS.saanjh).commission).toMatchObject({ state: 'agreed', agreed_bps: 1000, proposed_bps: null })
    expect(db.outbox[0]!.event_type).toBe('vendor.status_changed')
    // Now approved, the brand has a commission card with the agreed rate.
    await waitFor(() => expect(within(card()).getByText('10%')).toBeInTheDocument())
  })

  it('starts empty when the brand proposed nothing, and needs a rate to approve', async () => {
    const { user, db } = await open(VENDOR_IDS.rann, 'Rann Weaves')
    const rate = within(screen.getByRole('region', { name: 'Approval settings' })).getByRole('textbox', { name: 'Commission' })
    expect(rate).toHaveValue('')
    expect(rate).toHaveAccessibleDescription('The brand did not propose a rate. Enter the one you agreed with them. From 0% to 40%, with up to 2 decimals.')
    await user.click(screen.getByRole('checkbox', { name: 'Vendor agreement signed (offline)' }))
    await user.click(screen.getByRole('checkbox', { name: 'I checked that the Instagram or website shows their own work' }))
    const approve = screen.getByRole('button', { name: 'Approve vendor' })
    expect(approve).toBeDisabled()
    expect(approve).toHaveAccessibleDescription('Enter the commission below to approve.')
    await user.type(rate, '12')
    await waitFor(() => expect(approve).toBeEnabled())
    await user.click(approve)
    await waitFor(() => expect(vendorOf(db, VENDOR_IDS.rann).commission).toMatchObject({ state: 'agreed', agreed_bps: 1200 }))
  })
})
