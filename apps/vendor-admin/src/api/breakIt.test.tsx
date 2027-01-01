import { createVendorApiHandlers, VENDOR_IDS, eventId } from '@shazlo/mock-vendor-api'
import { act, screen, waitFor, within } from '@testing-library/react'
import { getResponse, http, HttpResponse } from 'msw'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fakeShell, renderModule, VENDOR_API_URL } from '../test/render'
import { server, vendorDb } from '../test/server'
import { setViewport } from '../test/viewport'
import { ApiError, createApi } from './http'

// What the admin does when vendor-api, or the token it was given, misbehaves. Each case runs through
// the real module runtime (the protocol client, the API client and the review queue, which loads on
// open) against the mock, with one route replaced where the mock would not misbehave by itself.
// Contract with the mock itself: mock.contract.test.ts.

const QUEUE = `${VENDOR_API_URL}/v1/admin/queue`
const envelope = (code: string, message: string) => ({ error: { code, message, request_id: 'req-1' } })
const tokenRequests = (shell: ReturnType<typeof fakeShell>) => shell.sent.filter((m) => m.type === 'token:request')
const queueTable = () => screen.findByRole('table', { name: 'Items waiting for review' }, { timeout: 10_000 })

describe('break-it: the token', () => {
  it('on a 401, asks the shell for a new token (reason unauthorized) once, retries with it, and shows the queue', async () => {
    let calls = 0
    const seen: (string | null)[] = []
    server.use(
      http.get(QUEUE, ({ request }) => {
        calls += 1
        seen.push(request.headers.get('authorization'))
        if (calls === 1) return HttpResponse.json(envelope('unauthorized', 'Token expired'), { status: 401 })
        return HttpResponse.json({ items: [], total: 0, limit: 50, offset: 0, counts: { all: 0, product: 0, brand_page: 0, application: 0 }, vendors: [] })
      }),
    )
    const { shell } = renderModule({ route: '/queue' })
    expect(await screen.findByText('Nothing waiting', {}, { timeout: 10_000 })).toBeInTheDocument()
    await waitFor(() => expect(calls).toBe(2))
    expect(tokenRequests(shell)).toHaveLength(1)
    expect(tokenRequests(shell)[0]!.payload).toEqual({ reason: 'unauthorized' })
    expect(seen.every((header) => /^Bearer mock\.vendor-api\./.test(header ?? ''))).toBe(true)
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('when the shell’s new token is refused too, stops after that one request and says the session ended', async () => {
    let calls = 0
    server.use(
      http.get(QUEUE, () => {
        calls += 1
        return HttpResponse.json(envelope('unauthorized', 'Token expired'), { status: 401 })
      }),
    )
    const { shell } = renderModule({ route: '/queue' })
    const alert = await screen.findByRole('alert', {}, { timeout: 10_000 })
    expect(alert).toHaveTextContent('The review queue did not load')
    expect(alert).toHaveTextContent('Token expired')
    expect(calls).toBe(2) // the first call and one retry: never a loop
    expect(tokenRequests(shell)).toHaveLength(1)
  })

  it('an expired module token is a 401 from the mock; renewing with another expired token ends in the error, not a loop', async () => {
    // The mock's clock is an hour ahead of the shell's, so every token the shell sends is expired.
    const { shell } = renderModule({ route: '/queue', now: new Date(Date.now() + 3_600_000) })
    const alert = await screen.findByRole('alert', {}, { timeout: 10_000 })
    expect(alert).toHaveTextContent('Your session has ended. Sign in again.')
    expect(tokenRequests(shell)).toHaveLength(1)
  })

  describe('when the shell goes away', () => {
    // Only the module's 15-second watch and the clock are faked; promises, fetch and React run for real.
    const fakeClock = () => vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
    afterEach(() => {
      vi.useRealTimers()
    })

    it('ends the session 30 seconds after the last token ran out, when the shell sends no new one', async () => {
      fakeClock()
      const shell = fakeShell({ as: 'priya' })
      renderModule({ route: '/queue', shell })
      expect(await queueTable()).toBeInTheDocument()
      // The token runs for 300 s. Inside the 30-second slack after it, the module keeps going.
      act(() => vi.advanceTimersByTime(315_000))
      expect(screen.queryByRole('heading', { name: 'Your session ended' })).toBeNull()
      expect(screen.getByRole('table', { name: 'Items waiting for review' })).toBeInTheDocument()
      // The first watch after the slack ends it, and says why.
      act(() => vi.advanceTimersByTime(30_000))
      expect(screen.getByRole('heading', { name: 'Your session ended' })).toBeInTheDocument()
      expect(screen.queryByRole('table', { name: 'Items waiting for review' })).toBeNull()
    })

    it('keeps going while the shell pushes a new token before the old one ends', async () => {
      fakeClock()
      const shell = fakeShell({ as: 'priya' })
      renderModule({ route: '/queue', shell })
      expect(await queueTable()).toBeInTheDocument()
      // The shell re-pushes auth at about 80% of the token's life (ADR 0001).
      for (let i = 0; i < 3; i += 1) {
        act(() => vi.advanceTimersByTime(240_000))
        shell.deliver(shell.auth())
      }
      act(() => vi.advanceTimersByTime(240_000))
      expect(screen.queryByRole('heading', { name: 'Your session ended' })).toBeNull()
      expect(screen.getByRole('table', { name: 'Items waiting for review' })).toBeInTheDocument()
    })
  })

  it('a 403 is shown as it is, and never asks the shell for a new token', async () => {
    server.use(http.get(QUEUE, () => HttpResponse.json(envelope('forbidden', ''), { status: 403 })))
    const { shell } = renderModule({ route: '/queue' })
    const alert = await screen.findByRole('alert', {}, { timeout: 10_000 })
    expect(alert).toHaveTextContent('Your role does not allow this. Ask a super admin.')
    expect(tokenRequests(shell)).toHaveLength(0)
  })
})

describe('break-it: vendor-api is down or slow', () => {
  it('when vendor-api is unreachable, says so, and Try again works once it is back', async () => {
    server.use(http.get(QUEUE, () => HttpResponse.error()))
    const { user } = renderModule({ route: '/queue' })
    // A network failure is retried twice before it is shown.
    const alert = await screen.findByRole('alert', {}, { timeout: 12_000 })
    expect(alert).toHaveTextContent('We could not reach Shazlo. Check your connection, or try again in a minute.')
    server.resetHandlers()
    await user.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await queueTable()).toBeInTheDocument()
    expect(screen.queryByRole('alert')).toBeNull()
  }, 20_000)

  it('shows a waiting queue only after a slow answer arrives, and never an error meanwhile', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    server.use(
      http.get(QUEUE, async () => {
        await gate
        return HttpResponse.json({ items: [], total: 0, limit: 50, offset: 0, counts: { all: 0, product: 0, brand_page: 0, application: 0 }, vendors: [] })
      }),
    )
    renderModule({ route: '/queue' })
    await screen.findByRole('heading', { level: 1, name: 'Review queue' }, { timeout: 10_000 })
    await new Promise((r) => setTimeout(r, 300))
    expect(screen.queryByRole('alert')).toBeNull()
    // The table shows placeholders, marked busy, until the answer arrives.
    expect(await queueTable()).toHaveAttribute('aria-busy', 'true')
    release()
    await screen.findByText('Nothing waiting', {}, { timeout: 10_000 })
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('a slow answer that arrives after the page was left does no harm', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    server.use(
      http.get(QUEUE, async () => {
        await gate
        return HttpResponse.json(envelope('internal_error', 'late'), { status: 500 })
      }),
    )
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { unmount } = renderModule({ route: '/queue' })
    await screen.findByRole('heading', { level: 1, name: 'Review queue' }, { timeout: 10_000 })
    unmount()
    release()
    await new Promise((r) => setTimeout(r, 50))
    // Nothing is rendered or logged once the page is gone.
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByRole('heading')).toBeNull()
    expect(errors).not.toHaveBeenCalled()
  })
})

describe('break-it: createApi on the wire', () => {
  const api = (getToken: () => string | null = () => 'token') => createApi<{ '/x': { get: { responses: { 200: { content: { 'application/json': { ok: true } } } } } } }>({ baseUrl: VENDOR_API_URL, getToken })
  const call = (a: ReturnType<typeof api>) => a.call((c) => c.GET('/x' as never) as never)
  const failure = async (a: ReturnType<typeof api>) => (await call(a).then(
    () => null,
    (e: unknown) => e,
  )) as ApiError

  it('a refused connection is an ApiError with status 0, never a raw TypeError', async () => {
    server.use(http.get(`${VENDOR_API_URL}/x`, () => HttpResponse.error()))
    const e = await failure(api())
    expect(e).toBeInstanceOf(ApiError)
    expect([e.status, e.code]).toEqual([0, 'network_error'])
  })

  it('a gateway page that is not JSON (502, 503, 504) is an ApiError with the generic wording', async () => {
    for (const status of [502, 503, 504]) {
      server.use(http.get(`${VENDOR_API_URL}/x`, () => new HttpResponse('<html>Bad gateway</html>', { status, headers: { 'Content-Type': 'text/html' } })))
      const e = await failure(api())
      expect(e).toBeInstanceOf(ApiError)
      expect([e.status, e.code]).toEqual([status, `http_${status}`])
      expect(e.message).toBe('Something went wrong on our side. Try again in a moment.')
    }
  })

  it('a 200 with a body that is not JSON does not throw a raw SyntaxError', async () => {
    server.use(http.get(`${VENDOR_API_URL}/x`, () => new HttpResponse('<html>maintenance</html>', { status: 200, headers: { 'Content-Type': 'text/html' } })))
    const result = await call(api()).then(
      (data) => ({ data }),
      (error: unknown) => ({ error }),
    )
    // Never data for an adapter to read, and never a raw SyntaxError: an ApiError.
    expect(result).not.toHaveProperty('data')
    expect((result as { error: unknown }).error).toBeInstanceOf(ApiError)
  })

  it('a 401 with no way to renew, or with no token held, is an ApiError at once', async () => {
    let calls = 0
    server.use(
      http.get(`${VENDOR_API_URL}/x`, () => {
        calls += 1
        return HttpResponse.json(envelope('unauthorized', 'Expired'), { status: 401 })
      }),
    )
    expect((await failure(api())).status).toBe(401)
    expect(calls).toBe(1)
  })

  it('parallel 401s share one renewal', async () => {
    let renewals = 0
    let token = 'old'
    server.use(
      http.get(`${VENDOR_API_URL}/x`, ({ request }) => (request.headers.get('authorization') === 'Bearer new' ? HttpResponse.json({ ok: true }) : HttpResponse.json(envelope('unauthorized', 'Expired'), { status: 401 }))),
    )
    const a = createApi<never>({
      baseUrl: VENDOR_API_URL,
      getToken: () => token,
      renew: async () => {
        renewals += 1
        await new Promise((r) => setTimeout(r, 20))
        token = 'new'
        return true
      },
    })
    const results = await Promise.all([1, 2, 3].map(() => a.call((c) => (c as never as { GET: (p: string) => Promise<{ data?: unknown; error?: unknown; response: Response }> }).GET('/x'))))
    expect(results).toEqual([{ ok: true }, { ok: true }, { ok: true }])
    expect(renewals).toBe(1)
  })
})

describe('break-it: values the admin does not know', () => {
  const vendor = { id: 'v1', name: 'Nila Handloom' }
  const item = (extra: Record<string, unknown>) => ({ id: 'a', kind: 'product', subject_id: 'p1', title: 'Known', detail: 'K-1', vendor, submitted_at: '2026-11-01T00:00:00Z', change: 'new', resubmission: 0, thumbnail_url: null, ...extra })

  it('a queue item of a kind it does not know is left out; a change it does not know falls back to what the kind implies', async () => {
    server.use(
      http.get(QUEUE, () =>
        HttpResponse.json({
          items: [item({ id: 'a', title: 'Known' }), item({ id: 'b', kind: 'bundle', title: 'From the future' }), item({ id: 'c', change: 'restock', title: 'Odd change', submitted_at: '2026-11-01T02:00:00Z' })],
          total: 3, limit: 50, offset: 0, counts: { all: 3, product: 2, brand_page: 0, application: 0 }, vendors: [vendor],
        }),
      ),
    )
    renderModule({ route: '/queue' })
    const table = await queueTable()
    await waitFor(() => expect(table).not.toHaveAttribute('aria-busy', 'true'))
    expect(screen.getByText('Known')).toBeInTheDocument()
    expect(screen.getByText('Odd change')).toBeInTheDocument()
    expect(screen.queryByText('From the future')).toBeNull()
  })
})

describe('break-it: statuses the admin does not know', () => {
  // The mock's own answer to a route, with values changed to ones this build has never seen.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const altered = (url: string, change: (body: any) => void) =>
    http.get(url, async ({ request }) => {
      const real = await getResponse(createVendorApiHandlers(() => vendorDb), request.clone())
      const body: unknown = await real!.json()
      change(body)
      return HttpResponse.json(body as never, { status: real!.status })
    })
  const NEW_STATUS = 'on_hold'
  const NEW_SELLS = 'kids'
  // A page that throws shows the route's error page instead of the screen.
  const noErrorPage = () => expect(screen.queryByRole('heading', { name: 'This page did not load' })).toBeNull()

  it('lists a vendor in a status it does not know, with that status and what it sells as sent and only Open in its menu', async () => {
    server.use(altered(`${VENDOR_API_URL}/v1/admin/vendors`, (page: { items: { id: string; status: string; sells: string }[] }) => {
      for (const v of page.items) if (v.id === VENDOR_IDS.kalki) Object.assign(v, { status: NEW_STATUS, sells: NEW_SELLS })
    }))
    const { user } = renderModule({ route: '/vendors' })
    const table = await screen.findByRole('table', { name: 'Vendors' }, { timeout: 10_000 })
    const link = await within(table).findByRole('link', { name: 'Kalki Studio' }, { timeout: 10_000 })
    const row = link.closest('tr')!
    expect(within(row).getByText(NEW_STATUS)).toBeInTheDocument()
    expect(within(row).getByText(NEW_SELLS)).toBeInTheDocument()
    expect(within(table).getByRole('link', { name: 'Nila Handloom' })).toBeInTheDocument()
    await user.click(within(row).getByRole('button', { name: 'Actions for Kalki Studio' }))
    expect(screen.getAllByRole('menuitem').map((m) => m.textContent)).toEqual(['Open'])
    noErrorPage()
  })

  it('shows a vendor page for a status it does not know, with that status and no decision to take', async () => {
    server.use(altered(`${VENDOR_API_URL}/v1/admin/vendors/:id`, (vendor: { status: string; sells: string }) => {
      Object.assign(vendor, { status: NEW_STATUS, sells: NEW_SELLS })
    }))
    renderModule({ route: `/vendors/${VENDOR_IDS.kalki}` })
    expect(await screen.findByRole('heading', { level: 1, name: 'Kalki Studio' }, { timeout: 10_000 })).toBeInTheDocument()
    expect(screen.getByText(NEW_STATUS)).toBeInTheDocument()
    expect(screen.getByText(NEW_SELLS)).toBeInTheDocument()
    for (const name of ['Approve vendor', 'Suspend', 'Reactivate']) expect(screen.queryByRole('button', { name })).toBeNull()
    noErrorPage()
  })

  it('lists an outbox event in a status it does not know, with that status as sent', async () => {
    let subject = ''
    server.use(altered(`${VENDOR_API_URL}/v1/admin/outbox`, (page: { items: { status: string; subject: string }[] }) => {
      subject = page.items[0]!.subject
      page.items[0]!.status = NEW_STATUS
    }))
    renderModule({ route: '/publishing' })
    const table = await screen.findByRole('table', { name: 'Outbox events' }, { timeout: 10_000 })
    await waitFor(() => expect(table).not.toHaveAttribute('aria-busy', 'true'))
    const row = within(table).getAllByText(subject)[0]!.closest('tr')!
    expect(within(row).getByText(NEW_STATUS)).toBeInTheDocument()
    noErrorPage()
  })

  it('shows a recent decision it does not know on the dashboard, with that word', async () => {
    let title = ''
    server.use(altered(`${VENDOR_API_URL}/v1/admin/summary`, (summary: { recent: { decision: string; title: string }[] }) => {
      title = summary.recent[0]!.title
      summary.recent[0]!.decision = 'escalated'
    }))
    renderModule({ route: '/dashboard' })
    const list = await screen.findByRole('list', { name: 'Recent decisions' }, { timeout: 10_000 })
    const item = within(list).getAllByText(title)[0]!.closest('li')!
    expect(within(item).getByText('escalated')).toBeInTheDocument()
    noErrorPage()
  })

  // The same values where the page draws them elsewhere: an event's details, and the phone's cards.
  const outboxWith = (id: string) => [
    altered(`${VENDOR_API_URL}/v1/admin/outbox`, (page: { items: { id: string; status: string }[] }) => {
      for (const e of page.items) if (e.id === id) e.status = NEW_STATUS
    }),
    altered(`${VENDOR_API_URL}/v1/admin/outbox/:id`, (event: { status: string }) => {
      event.status = NEW_STATUS
    }),
  ]

  it('opens the details of an outbox event in a status it does not know, with that status as sent', async () => {
    server.use(...outboxWith(eventId(1)))
    renderModule({ route: `/publishing?event=${eventId(1)}` })
    const details = await screen.findByRole('region', { name: 'Event details' }, { timeout: 10_000 })
    expect(await within(details).findByRole('heading', { name: 'Phulkari Dupatta — Mustard' })).toBeInTheDocument()
    expect(within(details).getByText(NEW_STATUS)).toBeInTheDocument()
    noErrorPage()
  })

  describe('on a phone', () => {
    const cards = async (name: string) => {
      const list = await screen.findByRole('list', { name }, { timeout: 10_000 })
      await waitFor(() => expect(list).not.toHaveAttribute('aria-busy', 'true'), { timeout: 10_000 })
      return list
    }

    it('shows a vendor card in a status it does not know, with that status and what it sells as sent and only Open in its menu', async () => {
      setViewport(390)
      server.use(altered(`${VENDOR_API_URL}/v1/admin/vendors`, (page: { items: { id: string; status: string; sells: string }[] }) => {
        for (const v of page.items) if (v.id === VENDOR_IDS.kalki) Object.assign(v, { status: NEW_STATUS, sells: NEW_SELLS })
      }))
      const { user } = renderModule({ route: '/vendors' })
      const list = await cards('Vendors')
      const card = (await within(list).findByRole('link', { name: 'Kalki Studio' }, { timeout: 10_000 })).closest('li')!
      expect(within(card).getByText(NEW_STATUS)).toBeInTheDocument()
      expect(within(card).getByText(NEW_SELLS)).toBeInTheDocument()
      expect(within(list).getByRole('link', { name: 'Nila Handloom' })).toBeInTheDocument()
      await user.click(within(card).getByRole('button', { name: 'Actions for Kalki Studio' }))
      expect(screen.getAllByRole('menuitem').map((m) => m.textContent)).toEqual(['Open'])
      noErrorPage()
    })

    it('shows an outbox event card in a status it does not know, with that status as sent', async () => {
      setViewport(390)
      server.use(...outboxWith(eventId(1)))
      renderModule({ route: '/publishing' })
      const list = await cards('Outbox events')
      const card = (await within(list).findByRole('button', { name: 'Phulkari Dupatta — Mustard' }, { timeout: 10_000 })).closest('li')!
      expect(within(card).getByText(NEW_STATUS)).toBeInTheDocument()
      noErrorPage()
    })
  })
})
