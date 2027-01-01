import { ADMIN_IDS, eventId } from '@shazlo/mock-vendor-api'
import { act, screen, waitFor, within, fireEvent } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { describe, expect, it, vi } from 'vitest'
import { OUTBOX_STATUSES } from '../../lib/status'
import { renderModule } from '../../test/render'
import { server } from '../../test/server'
import { isSemibold } from '../../test/style'
import { setViewport } from '../../test/viewport'

type Router = ReturnType<typeof renderModule>['router']

// Seed (packages/mock-vendor-api): 16 outbox events, newest first. One failed (the Phulkari
// dupatta, 6 tries), one retrying, two waiting, twelve delivered.
const ALL = [
  'Phulkari Dupatta — Mustard',
  'Linen Co-ord Set — Indigo',
  'Handloom Cotton Shirt — Rust',
  'Nila Handloom',
  'Bandhani Silk Dupatta',
  'Kalki Studio',
  'Chikankari Kurti — Ivory',
  'Kala Cotton Jacket',
  'Trendz Outlet',
  'Leheriya Cotton Dupatta',
  'Bagru Print Palazzo',
  'Ikat Cotton Wrap Dress',
  'Kantha Stitch Jacket',
  'Sutra Collective',
  'Shibori Indigo Scarf',
  'Jamdani Cotton Saree',
]

async function eventsTable() {
  // The first visit compiles the screen's chunk; give it room on a busy machine.
  return screen.findByRole('table', { name: 'Outbox events' }, { timeout: 10_000 })
}

// Data rows only (the first row holds the column headers).
function rows(table: HTMLElement) {
  return within(table).getAllByRole('row').slice(1)
}

function items(table: HTMLElement) {
  return rows(table).map((r) => r.getAttribute('data-item'))
}

async function waitForItems(expected: string[]) {
  const table = await eventsTable()
  await waitFor(
    () => {
      expect(table).not.toHaveAttribute('aria-busy', 'true')
      expect(items(table)).toEqual(expected)
    },
    { timeout: 10_000 },
  )
  return table
}

function row(table: HTMLElement, item: string) {
  return rows(table).find((r) => r.getAttribute('data-item') === item)!
}

function params(router: Router) {
  return new URLSearchParams(router.state.location.search)
}

// The seed's events with a status, in the outbox's order (newest first).
const SEED: Record<(typeof OUTBOX_STATUSES)[number], string[]> = {
  waiting: ['Handloom Cotton Shirt — Rust', 'Nila Handloom'],
  retrying: ['Linen Co-ord Set — Indigo'],
  failed: ['Phulkari Dupatta — Mustard'],
  delivered: ALL.slice(4),
}
const TAB: Record<(typeof OUTBOX_STATUSES)[number], string> = { waiting: 'Waiting 2', retrying: 'Retrying 1', failed: 'Failed 1', delivered: 'Delivered 12' }

async function waitForCards(expected: string[]) {
  const list = await screen.findByRole('list', { name: 'Outbox events' }, { timeout: 10_000 })
  await waitFor(
    () => {
      expect(list).not.toHaveAttribute('aria-busy', 'true')
      expect(within(list).getAllByRole('listitem').map((li) => li.getAttribute('data-item'))).toEqual(expected)
    },
    { timeout: 10_000 },
  )
  return list
}

describe('A-10 Publishing to the app', { timeout: 40_000 }, () => {
  it('names itself to the shell and shows the outbox with its figures', async () => {
    const { shell } = renderModule({ route: '/publishing' })
    expect(await screen.findByRole('heading', { level: 1, name: 'Publishing to the app' })).toBeInTheDocument()
    await waitFor(() => expect(shell.titles()).toContainEqual({ path: '/publishing', title: 'Publishing to the app' }))
    expect(screen.getByText('Approved changes reach the consumer app through the outbox. Failed events retry a few times on their own, then wait for you. You can also retry them now.')).toBeInTheDocument()

    const delivered = await screen.findByRole('group', { name: 'Delivered in the last 24 h' })
    await waitFor(() => expect(within(delivered).getByText('324')).toBeInTheDocument())
    expect(within(screen.getByRole('group', { name: 'Waiting' })).getByText('2')).toBeInTheDocument()
    expect(within(screen.getByRole('group', { name: 'Retrying' })).getByText('1')).toBeInTheDocument()
    expect(within(screen.getByRole('group', { name: 'Failed' })).getByText('1')).toBeInTheDocument()

    const tabs = screen.getByRole('tablist', { name: 'Event status' })
    await waitFor(() => expect(within(tabs).getAllByRole('tab').map((t) => t.textContent)).toEqual(['All 16', 'Waiting 2', 'Retrying 1', 'Failed 1', 'Delivered 12']))

    const table = await waitForItems(ALL)
    expect(within(table).getAllByRole('columnheader').map((c) => c.textContent)).toEqual(['Event', 'Item', 'Vendor', 'Status', 'Tries', 'Last attempt', 'Next attempt'])
    for (const name of ['Event', 'Item', 'Vendor', 'Status', 'Tries', 'Last attempt', 'Next attempt']) {
      expect(isSemibold(within(table).getByRole('columnheader', { name }))).toBe(true)
    }
    const failed = row(table, 'Phulkari Dupatta — Mustard')
    // The item's name in semibold; each row ends in a chevron, as it opens the event's details.
    expect(isSemibold(within(failed).getByText('Phulkari Dupatta — Mustard'))).toBe(true)
    expect(failed.querySelector('[data-chevron]')!.closest('[aria-hidden="true"]')).not.toBeNull()
    expect(within(failed).getByText('product.published')).toBeInTheDocument()
    expect(within(failed).getByText('Nila Handloom')).toBeInTheDocument()
    expect(within(failed).getByText('Failed')).toBeInTheDocument()
    expect(within(failed).getByText('6')).toBeInTheDocument()
    expect(within(failed).getByText('58 min ago')).toBeInTheDocument()
    expect(within(failed).getByText('—')).toBeInTheDocument()

    const retrying = row(table, 'Linen Co-ord Set — Indigo')
    expect(within(retrying).getByText('Retrying')).toBeInTheDocument()
    expect(within(retrying).getByText('In 4 min')).toBeInTheDocument()

    const waiting = row(table, 'Handloom Cotton Shirt — Rust')
    expect(within(waiting).getByText('product.published')).toBeInTheDocument()
    expect(within(waiting).getByText('Waiting')).toBeInTheDocument()
    // Never tried yet: no last attempt.
    expect(within(waiting).getByText('—')).toBeInTheDocument()

    expect(screen.getByRole('button', { name: 'Retry all failed (1)' })).toBeEnabled()
    expect(screen.queryByRole('region', { name: 'Event details' })).toBeNull()
  })

  it('switches status tabs through the URL', async () => {
    const { user, router } = renderModule({ route: '/publishing' })
    await waitForItems(ALL)
    await user.click(screen.getByRole('tab', { name: 'Waiting 2' }))
    expect(params(router).get('status')).toBe('waiting')
    await waitForItems(['Handloom Cotton Shirt — Rust', 'Nila Handloom'])
    expect(screen.getByRole('tab', { name: 'Waiting 2' })).toHaveAttribute('aria-selected', 'true')

    await user.click(screen.getByRole('tab', { name: 'Failed 1' }))
    await waitForItems(['Phulkari Dupatta — Mustard'])

    await router.navigate(-1)
    await waitForItems(['Handloom Cotton Shirt — Rust', 'Nila Handloom'])
  })

  it('opens an event from the link on its tab', async () => {
    renderModule({ route: `/publishing?status=retrying&event=${eventId(2)}` })
    await waitForItems(['Linen Co-ord Set — Indigo'])
    const details = await screen.findByRole('region', { name: 'Event details' })
    expect(within(details).getByRole('heading', { name: 'Linen Co-ord Set — Indigo' })).toBeInTheDocument()
    expect(within(details).getByText('HTTP 503 from central app: try again shortly')).toBeInTheDocument()
  })

  it('shows an event’s details when its row is chosen by click or Enter', async () => {
    const { user, router } = renderModule({ route: '/publishing' })
    const table = await waitForItems(ALL)

    await user.click(within(row(table, 'Phulkari Dupatta — Mustard')).getByText('product.published'))
    expect(params(router).get('event')).toBe(eventId(1))
    const details = await screen.findByRole('region', { name: 'Event details' })
    expect(within(details).getByRole('heading', { name: 'Phulkari Dupatta — Mustard' })).toBeInTheDocument()
    expect(within(details).getByText('product.published')).toBeInTheDocument()
    expect(within(details).getByText('Nila Handloom')).toBeInTheDocument()
    expect(within(details).getByText('6')).toBeInTheDocument()
    expect(within(details).getByText(/^(Today|Yesterday), \d\d:\d\d$/, { selector: 'dd' })).toBeInTheDocument()
    expect(within(details).getByText('HTTP 500 from central app: embedding service timed out')).toBeInTheDocument()
    const payload = within(details).getByRole('region', { name: 'Payload' })
    expect(payload).toHaveAttribute('tabindex', '0')
    expect(payload).toHaveTextContent('"idempotency_key": "idem_1"')
    expect(within(details).getByRole('button', { name: 'Retry now' })).toBeInTheDocument()
    expect(row(table, 'Phulkari Dupatta — Mustard')).toHaveAttribute('aria-selected', 'true')

    // Keyboard: focus a row and press Enter.
    row(table, 'Bandhani Silk Dupatta').focus()
    await user.keyboard('{Enter}')
    expect(params(router).get('event')).toBe(eventId(5))
    await waitFor(() => expect(within(details).getByRole('heading', { name: 'Bandhani Silk Dupatta' })).toBeInTheDocument())
    // Delivered events cannot be retried.
    expect(within(details).queryByRole('button', { name: 'Retry now' })).toBeNull()
    expect(within(details).getByRole('button', { name: 'Copy payload' })).toBeInTheDocument()

    await user.click(within(details).getByRole('button', { name: 'Close details' }))
    expect(params(router).get('event')).toBeNull()
    expect(screen.queryByRole('region', { name: 'Event details' })).toBeNull()
  })

  it('puts one event back in the queue and updates its row', async () => {
    const { user, shell } = renderModule({ route: `/publishing?event=${eventId(1)}` })
    const table = await waitForItems(ALL)
    const details = await screen.findByRole('region', { name: 'Event details' })
    await user.click(within(details).getByRole('button', { name: 'Retry now' }))

    await waitFor(() => expect(shell.toasts()).toContainEqual({ level: 'success', message: 'Back in the queue. It is sent again within a minute.' }))
    const failed = () => row(table, 'Phulkari Dupatta — Mustard')
    await waitFor(() => expect(within(failed()).getByText('Waiting')).toBeInTheDocument(), { timeout: 10_000 })
    expect(within(failed()).getByText('0')).toBeInTheDocument()
    // Still on its way, so it can be hurried again; the history says who put it back.
    expect(within(details).getByRole('button', { name: 'Retry now' })).toBeEnabled()
    expect(await within(details).findByText('Put back by Reviewer')).toBeInTheDocument()
    await waitFor(() => expect(screen.getByRole('tab', { name: 'Failed 0' })).toBeInTheDocument())
  })

  it('says an event was already delivered when someone else retried it first', async () => {
    const { user, db } = renderModule({ route: `/publishing?event=${eventId(1)}` })
    await waitForItems(ALL)
    const details = await screen.findByRole('region', { name: 'Event details' })
    db.outbox.find((e) => e.id === eventId(1))!.status = 'sent'
    await user.click(within(details).getByRole('button', { name: 'Retry now' }))

    // vendor-api's `invalid_outbox_status` keeps its own message; it is not a vendor's status.
    expect(await within(details).findByText('This event was already delivered.')).toBeInTheDocument()
    // The list is read again, so the row and the card say what happened.
    await waitFor(() => expect(within(details).queryByRole('button', { name: 'Retry now' })).toBeNull())
    expect(await within(details).findByText('This event was already delivered.')).toBeInTheDocument()
    expect(within(details).queryByText(/vendor’s status/)).toBeNull()
  })

  it('retries every failed event at once', async () => {
    const { user, shell } = renderModule({ route: '/publishing' })
    const table = await waitForItems(ALL)
    await user.click(screen.getByRole('button', { name: 'Retry all failed (1)' }))

    await waitFor(() => expect(shell.toasts()).toContainEqual({ level: 'success', message: 'Retried 1 event. It is sent again within a minute.' }))
    await waitFor(() => expect(within(row(table, 'Phulkari Dupatta — Mustard')).getByText('Waiting')).toBeInTheDocument(), { timeout: 10_000 })
    const retryAll = await screen.findByRole('button', { name: 'Retry all failed' })
    expect(retryAll).toBeDisabled()
    expect(retryAll).toHaveAccessibleDescription('Nothing has failed')
  })

  it('cannot retry all when nothing has failed, and says why', async () => {
    const { db } = renderModule({ route: '/publishing' })
    for (const e of db.outbox) if (e.status === 'dead') Object.assign(e, { status: 'sent' })
    await waitForItems(ALL)
    const retryAll = screen.getByRole('button', { name: 'Retry all failed' })
    expect(retryAll).toBeDisabled()
    expect(retryAll).toHaveAccessibleDescription('Nothing has failed')
    expect(screen.getByRole('tab', { name: 'Failed 0' })).toBeInTheDocument()
  })

  it('copies the payload, and says when the copy fails', async () => {
    const { user, shell } = renderModule({ route: `/publishing?event=${eventId(3)}` })
    await waitForItems(ALL)
    // user-event installs its own clipboard; watch that one.
    const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValueOnce(undefined)
    const details = await screen.findByRole('region', { name: 'Event details' })
    await user.click(within(details).getByRole('button', { name: 'Copy payload' }))
    await waitFor(() => expect(shell.toasts()).toContainEqual({ level: 'success', message: 'Payload copied' }))
    const copied = JSON.parse(write.mock.calls[0]![0])
    expect(copied).toMatchObject({ event: 'product.published', idempotency_key: 'idem_3', subject: 'Handloom Cotton Shirt — Rust' })

    write.mockRejectedValueOnce(new Error('Denied'))
    await user.click(within(details).getByRole('button', { name: 'Copy payload' }))
    await waitFor(() => expect(shell.toasts()).toContainEqual({ level: 'error', message: 'Could not copy. Select the payload and copy it yourself.' }))
  })

  it('says when a tab is empty, and shows a load error with a way to try again', async () => {
    const { user, router, db } = renderModule({ route: '/publishing' })
    for (const e of db.outbox) if (e.status === 'pending' && e.attempts > 0) Object.assign(e, { status: 'sent' })
    await waitForItems(ALL)
    await user.click(screen.getByRole('tab', { name: /^Retrying/ }))
    expect(await screen.findByRole('heading', { name: 'Nothing retrying' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Show all events' }))
    expect(params(router).get('status')).toBeNull()

    server.use(http.get('*/v1/admin/outbox', () => HttpResponse.json({ error: { code: 'forbidden', message: 'The outbox is not available to your role.', request_id: 'r' } }, { status: 403 })))
    await router.navigate('/publishing?status=waiting')
    expect(await screen.findByText('Events did not load')).toBeInTheDocument()
    expect(screen.getByText('The outbox is not available to your role.')).toBeInTheDocument()
    server.resetHandlers()
    await user.click(screen.getByRole('button', { name: 'Try again' }))
    await waitForItems(['Handloom Cotton Shirt — Rust', 'Nila Handloom'])
    expect(screen.queryByText('Events did not load')).toBeNull()
  })
})

// Shazlo One's home links to /vendors/publishing?status=<status>; the shell opens the module at
// /publishing?status=<status>, or sends it there with `navigate` when it is already open.
describe('A-10 Publishing: deep links from the Shazlo One home', { timeout: 40_000 }, () => {
  for (const status of OUTBOX_STATUSES) {
    it(`opens ?status=${status} with that filter on a desktop`, async () => {
      const { shell, router } = renderModule({ route: `/publishing?status=${status}` })
      await waitForItems(SEED[status])
      expect(screen.getByRole('tab', { selected: true })).toHaveTextContent(TAB[status])
      expect(params(router).get('status')).toBe(status)
      // The shell keeps the filter in its own URL.
      await waitFor(() => expect(shell.titles()).toContainEqual({ path: `/publishing?status=${status}`, title: 'Publishing to the app' }))
    })

    it(`opens ?status=${status} with that filter on a phone`, async () => {
      setViewport(390)
      renderModule({ route: `/publishing?status=${status}` })
      await waitForCards(SEED[status])
      expect(screen.queryByRole('table')).toBeNull()
      expect(screen.getByRole('tab', { selected: true })).toHaveTextContent(TAB[status])
    })
  }

  it('follows the shell to each filter while open, and back to all', async () => {
    const { shell } = renderModule({ route: '/publishing' })
    await waitForItems(ALL)
    for (const status of OUTBOX_STATUSES) {
      shell.navigate(`/publishing?status=${status}`)
      await waitForItems(SEED[status])
      expect(screen.getByRole('tab', { selected: true })).toHaveTextContent(TAB[status])
    }
    shell.navigate('/publishing')
    await waitForItems(ALL)
    expect(screen.getByRole('tab', { selected: true })).toHaveTextContent('All 16')
  })

  it('keeps a chosen event open from the link along with the filter', async () => {
    renderModule({ route: `/publishing?status=failed&event=${eventId(1)}` })
    await waitForItems(SEED.failed)
    expect(within(await screen.findByRole('region', { name: 'Event details' })).getByRole('heading', { name: 'Phulkari Dupatta — Mustard' })).toBeInTheDocument()
  })

  it('closes the event on a phone without leaving it behind Back, and shows it until it is gone', async () => {
    setViewport(390)
    const { user, router } = renderModule({ route: '/publishing' })
    await waitForCards(ALL)
    await act(() => router.navigate(`/publishing?event=${eventId(1)}`))
    const dialog = await screen.findByRole('dialog', { name: 'Event details' })
    await within(dialog).findByRole('heading', { name: 'Phulkari Dupatta — Mustard' })
    await user.click(within(dialog).getByRole('button', { name: /^Close/ }))
    expect(params(router).get('event')).toBeNull()
    expect(router.state.historyAction).toBe('REPLACE')
    // Fading out, it still shows the event, not an empty sheet.
    if (dialog.isConnected) expect(dialog).toHaveTextContent('Phulkari Dupatta — Mustard')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('shows every event for a status it does not know, and for an empty one', async () => {
    const { shell } = renderModule({ route: '/publishing?status=Failed' })
    await waitForItems(ALL)
    expect(screen.getByRole('tab', { selected: true })).toHaveTextContent('All 16')
    shell.navigate('/publishing?status=')
    await waitForItems(ALL)
    expect(screen.getByRole('tab', { selected: true })).toHaveTextContent('All 16')
  })

  it('draws its tabs as pressable', async () => {
    renderModule({ route: '/publishing?status=failed' })
    await waitForItems(SEED.failed)
    for (const tab of screen.getAllByRole('tab')) {
      expect(getComputedStyle(tab).cursor).toBe('pointer')
      expect(isSemibold(tab)).toBe(true)
    }
  })
})

// The outbox on vendor-api's own routes (#298): pages, one event's body and history, and what can go
// wrong between them.
describe('A-10 Publishing against vendor-api', { timeout: 40_000 }, () => {
  const requests = () => {
    const seen: string[] = []
    server.events.removeAllListeners()
    server.events.on('request:start', ({ request }) => {
      const url = new URL(request.url)
      if (url.pathname.includes('/outbox')) seen.push(`${request.method} ${url.pathname}${url.search}`)
    })
    return seen
  }
  // 250 more delivered events, older than the seed's.
  const fill = (db: ReturnType<typeof renderModule>['db'], n: number) => {
    const last = db.outbox[db.outbox.length - 1]!
    for (let i = 0; i < n; i += 1) db.outbox.push({ ...last, id: `old_${i}`, subject: `Old item ${i}`, created_at: new Date(Date.parse(last.created_at) - (i + 1) * 60_000).toISOString(), history: [] })
  }

  it('asks the server for a tab by state, a hundred at a time, and asks once on the All tab', async () => {
    const seen = requests()
    const { user } = renderModule({ route: '/publishing' })
    await waitForItems(ALL)
    expect(seen).toEqual(['GET /v1/admin/outbox?limit=100&offset=0'])
    await user.click(screen.getByRole('tab', { name: 'Retrying 1' }))
    await waitForItems(['Linen Co-ord Set — Indigo'])
    expect(seen.at(-1)).toBe('GET /v1/admin/outbox?state=retrying&limit=100&offset=0')
  })

  it('has no Show more when everything is on screen', async () => {
    renderModule({ route: '/publishing' })
    await waitForItems(ALL)
    expect(screen.queryByRole('button', { name: 'Show more' })).toBeNull()
    expect(screen.queryByText(/^Showing /)).toBeNull()
  })

  it('shows more a page at a time, each event once even when the list moved in between', async () => {
    const view = renderModule({ route: '/publishing' })
    fill(view.db, 134)
    const table = await eventsTable()
    await waitFor(() => expect(rows(table)).toHaveLength(100), { timeout: 10_000 })
    expect(screen.getByText('Showing 100 of 150')).toBeInTheDocument()
    // Something new arrives on top, pushing one row onto the second page.
    view.db.outbox.unshift({ ...view.db.outbox[0]!, id: 'fresh', subject: 'Fresh item', created_at: new Date().toISOString(), history: [] })
    await view.user.click(screen.getByRole('button', { name: 'Show more' }))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Show more' })).toBeNull(), { timeout: 10_000 })
    const shown = items(table)
    expect(new Set(shown).size).toBe(shown.length)
    expect(shown).toHaveLength(150)
  })

  it('loads the body and history when an event is opened, newest first', async () => {
    let release = () => {}
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    server.use(http.get('*/v1/admin/outbox/:id', async () => {
      await held
    }))
    const { db, user } = renderModule({ route: '/publishing' })
    db.outbox[0]!.history.unshift({ created_at: db.outbox[0]!.created_at, kind: 'retry', outcome: 'put back by an admin', actor_id: ADMIN_IDS.priya })
    const table = await waitForItems(ALL)
    await user.click(within(row(table, 'Phulkari Dupatta — Mustard')).getByText('product.published'))
    const details = await screen.findByRole('region', { name: 'Event details' })
    // The card is there at once; what has to be fetched shows as loading.
    expect(within(details).getByRole('heading', { name: 'Phulkari Dupatta — Mustard' })).toBeInTheDocument()
    expect(within(details).getByRole('status', { name: 'Loading the event' })).toBeInTheDocument()
    expect(within(details).getByRole('button', { name: 'Copy payload' })).toBeDisabled()
    release()
    expect(await within(details).findByRole('region', { name: 'Payload' })).toHaveTextContent('"idempotency_key": "idem_1"')
    const history = within(details).getByRole('list', { name: 'History' })
    const lines = within(history).getAllByRole('listitem').map((li) => li.textContent)
    expect(lines).toHaveLength(2)
    expect(lines[0]).toContain('Failed for good: HTTP 500')
    expect(lines[1]).toContain('Put back by Reviewer')
    expect(within(details).queryByText(ADMIN_IDS.priya)).toBeNull()
  })

  it('says when the event could not be loaded, and tries again', async () => {
    server.use(http.get('*/v1/admin/outbox/:id', () => HttpResponse.json({ error: { code: 'forbidden', message: 'Not this one.', request_id: 'r' } }, { status: 403 }), { once: true }))
    const { user } = renderModule({ route: `/publishing?event=${eventId(1)}` })
    await waitForItems(ALL)
    const details = await screen.findByRole('region', { name: 'Event details' })
    expect(await within(details).findByText('This event did not load', {}, { timeout: 10_000 })).toBeInTheDocument()
    await user.click(within(details).getByRole('button', { name: 'Try again' }))
    expect(await within(details).findByRole('region', { name: 'Payload' }, { timeout: 10_000 })).toBeInTheDocument()
  })

  it('opens a linked event that is not on the tab or the page', async () => {
    const { db } = renderModule({ route: '/publishing?status=failed&event=old_5' })
    fill(db, 10)
    await waitForItems(['Phulkari Dupatta — Mustard'])
    const details = await screen.findByRole('region', { name: 'Event details' })
    expect(await within(details).findByRole('heading', { name: 'Old item 5' }, { timeout: 10_000 })).toBeInTheDocument()
  })

  it.each(['nope', '00000000-0000-0000-0000-000000000000', '..', 'a%2Fb', 'retry-dead', 'x y'])('says there is no such event for ?event=%s, and closes', async (id) => {
    const seen = requests()
    const { user, router } = renderModule({ route: `/publishing?event=${id}` })
    await waitForItems(ALL)
    const details = await screen.findByRole('region', { name: 'Event details' })
    expect(await within(details).findByText('We could not find that event. It may have been removed.', {}, { timeout: 10_000 })).toBeInTheDocument()
    expect(within(details).queryByRole('button', { name: 'Retry now' })).toBeNull()
    // Nothing but reads of the outbox and, at most, of that one id.
    expect(seen.every((r) => r.startsWith('GET /v1/admin/outbox'))).toBe(true)
    await user.click(within(details).getByRole('button', { name: 'Close details' }))
    expect(params(router).get('event')).toBeNull()
  })

  it('keeps an event open when it leaves the tab', async () => {
    const { user } = renderModule({ route: `/publishing?status=failed&event=${eventId(1)}` })
    const table = await waitForItems(['Phulkari Dupatta — Mustard'])
    const details = await screen.findByRole('region', { name: 'Event details' })
    await user.click(await within(details).findByRole('button', { name: 'Retry now' }))
    await waitFor(() => expect(screen.getByRole('heading', { name: 'No failed events' })).toBeInTheDocument(), { timeout: 10_000 })
    expect(table).not.toBeInTheDocument()
    const open = screen.getByRole('region', { name: 'Event details' })
    expect(within(open).getByRole('heading', { name: 'Phulkari Dupatta — Mustard' })).toBeInTheDocument()
    expect(within(open).getByText('Waiting')).toBeInTheDocument()
  })

  it('shows the server’s answer for an event it is sending right now', async () => {
    const { user, db } = renderModule({ route: `/publishing?event=${eventId(2)}` })
    await waitForItems(ALL)
    const details = await screen.findByRole('region', { name: 'Event details' })
    Object.assign(db.outbox.find((e) => e.id === eventId(2))!, { status: 'sending', locked_at: new Date().toISOString() })
    await user.click(within(details).getByRole('button', { name: 'Retry now' }))
    expect(await within(details).findByText('This event is being sent right now.')).toBeInTheDocument()
  })

  it('keeps the rows under the banner when vendor-api stops answering a later refresh', async () => {
    const { user } = renderModule({ route: '/publishing' })
    await waitForItems(ALL)
    server.use(http.get('*/v1/admin/outbox', () => HttpResponse.error()))
    await user.click(screen.getByRole('button', { name: /^Retry all failed/ }))
    expect(await screen.findByText('Events did not load', {}, { timeout: 10_000 })).toBeInTheDocument()
    expect(screen.getByRole('table', { name: 'Outbox events' })).toBeInTheDocument()
    expect(rows(screen.getByRole('table', { name: 'Outbox events' }))).toHaveLength(16)
  })

  it('is not put back by a 30 s refresh that was already on its way when an event was retried', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
    try {
      const { user, db } = renderModule({ route: `/publishing?event=${eventId(1)}` })
      const table = await waitForItems(ALL)
      const details = await screen.findByRole('region', { name: 'Event details' })
      const retry = await within(details).findByRole('button', { name: 'Retry now' })
      // What the outbox looked like before the retry, held back until after it.
      const before = { items: db.outbox.map(({ payload: _p, history: _h, ...e }) => structuredClone(e)), total: 16, limit: 100, offset: 0, counts: { all: 16, waiting: 2, retrying: 1, failed: 1, delivered: 12 } }
      let release = () => {}
      const held = new Promise<void>((resolve) => {
        release = resolve
      })
      let asked = 0
      server.use(http.get('*/v1/admin/outbox', async () => {
        asked += 1
        await held
        return HttpResponse.json(before)
      }, { once: true }))
      vi.advanceTimersByTime(31_000)
      await waitFor(() => expect(asked).toBe(1))
      await user.click(retry)
      const failed = () => row(table, 'Phulkari Dupatta — Mustard')
      await waitFor(() => expect(within(failed()).getByText('Waiting')).toBeInTheDocument(), { timeout: 10_000 })
      release()
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(within(failed()).getByText('Waiting')).toBeInTheDocument()
      expect(screen.getByRole('tab', { name: 'Failed 0' })).toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps the keyboard on Retry now once the retry is done', async () => {
    const { user } = renderModule({ route: `/publishing?event=${eventId(1)}` })
    const details = await screen.findByRole('region', { name: 'Event details' })
    const retry = await within(details).findByRole('button', { name: 'Retry now' })
    let release = () => {}
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    // Held, then answered by the mock as usual.
    server.use(http.post('*/v1/admin/outbox/:id/retry', async () => void (await held)))
    retry.focus()
    await user.keyboard('{Enter}')
    // A browser drops the focus of a button that is disabled while it works; jsdom does not.
    await waitFor(() => expect(retry).toBeDisabled())
    retry.blur()
    release()
    await within(details).findByText('Put back by Reviewer')
    await waitFor(() => expect(within(details).getByRole('button', { name: 'Retry now' })).toHaveFocus())
  })

  // One button of each kind: where it is, and the POST it sends.
  const RETRIES = [
    { name: 'Retry now', button: /^Retry now$/, post: '*/v1/admin/outbox/:id/retry' },
    { name: 'Retry all failed', button: /^Retry all failed/, post: '*/v1/admin/outbox/retry-dead' },
  ] as const

  // Counts the POSTs and leaves the answering to the mock. The first is held, so it stays in flight.
  function holdPosts(url: string, answer?: () => Response) {
    const held = { sent: 0, release: () => {} }
    const gate = new Promise<void>((resolve) => {
      held.release = resolve
    })
    server.use(
      http.post(url, async () => {
        held.sent += 1
        await gate
        return answer?.()
      }),
    )
    return held
  }

  async function retryButton(name: RegExp) {
    renderModule({ route: `/publishing?event=${eventId(1)}` })
    await waitForItems(ALL)
    await within(await screen.findByRole('region', { name: 'Event details' })).findByRole('button', { name: 'Retry now' })
    return screen.getByRole('button', { name })
  }

  it.each(RETRIES)('sends one request for two clicks on $name that arrive before it redraws', async ({ button, post }) => {
    const posts = holdPosts(post)
    const target = await retryButton(button)
    act(() => {
      target.click()
      target.click()
    })
    await waitFor(() => expect(posts.sent).toBeGreaterThan(0))
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(posts.sent).toBe(1)
    // Answered before the next test, whose outbox it would otherwise change.
    posts.release()
    await new Promise((resolve) => setTimeout(resolve, 200))
  })

  it.each(RETRIES)('ignores the second click of a double-click on $name, however fast the answer was', async ({ button, post }) => {
    const posts = holdPosts(post)
    posts.release()
    const target = await retryButton(button)
    fireEvent.click(target, { detail: 2 })
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(posts.sent).toBe(0)
  })

  it.each(RETRIES)('does not press $name again while Enter is held down', async ({ button }) => {
    const target = await retryButton(button)
    // Not cancelled, a browser turns every repeat into another click.
    expect(fireEvent.keyDown(target, { key: 'Enter', repeat: true })).toBe(false)
    expect(fireEvent.keyDown(target, { key: 'Enter' })).toBe(true)
  })

  it.each([
    { left: 'nothing is left to retry', failures: 0 },
    { left: 'an event failed again meanwhile', failures: 1 },
  ])('keeps the keyboard on the page after Retry all failed when $left', async ({ failures }) => {
    const { user, db } = renderModule({ route: '/publishing' })
    await waitForItems(ALL)
    // With failures left, the answer changes nothing in the outbox.
    const posts = holdPosts('*/v1/admin/outbox/retry-dead', failures ? () => HttpResponse.json({ retried: 0 }) : undefined)
    const all = screen.getByRole('button', { name: /^Retry all failed/ })
    all.focus()
    await user.keyboard('{Enter}')
    await waitFor(() => expect(all).toBeDisabled())
    all.blur()
    posts.release()
    await waitFor(() => expect(document.activeElement).not.toBe(document.body))
    await new Promise((resolve) => setTimeout(resolve, 200))
    const expected = db.outbox.some((e) => e.status === 'dead') ? screen.getByRole('button', { name: /^Retry all failed/ }) : screen.getByRole('tab', { name: /^All/ })
    expect(expected).toHaveFocus()
  })

  it('breaks a long error with no spaces inside the card', async () => {
    const { db } = renderModule({ route: '/publishing' })
    db.outbox.find((e) => e.id === eventId(1))!.last_error = 'x'.repeat(900)
    const table = await waitForItems(ALL)
    fireEvent.click(row(table, 'Phulkari Dupatta — Mustard'))
    const details = await screen.findByRole('region', { name: 'Event details' })
    expect(await within(details).findByText('x'.repeat(900))).toHaveStyle({ overflowWrap: 'anywhere' })
  })

  it('opens a 256 KB payload and copies all of it', async () => {
    const { db, user } = renderModule({ route: `/publishing?event=${eventId(1)}` })
    db.outbox[0]!.payload = { blob: 'x'.repeat(256 * 1024) }
    await waitForItems(ALL)
    const details = await screen.findByRole('region', { name: 'Event details' })
    await within(details).findByRole('region', { name: 'Payload' }, { timeout: 10_000 })
    const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValueOnce(undefined)
    await user.click(within(details).getByRole('button', { name: 'Copy payload' }))
    await waitFor(() => expect(write).toHaveBeenCalled())
    expect(write.mock.calls[0]![0].length).toBeGreaterThan(256 * 1024)
  })
})
