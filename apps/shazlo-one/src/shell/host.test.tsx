import { act, screen, waitFor, within } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resolveModule } from '../app/registry'
import { catalogue } from '../test/modules'
import { moduleMessage, postFromFrame } from '../test/frames'
import { renderShell } from '../test/render'
import { server } from '../test/server'
import { frameSrc, IFRAME_SANDBOX } from './ModuleHost'
import { MODULE_TEXT, moduleText } from './moduleText'

// The module host's hardening (ADR 0001 §3 to §7), against the Catalogue stand-in module.
const ORIGIN = 'https://catalogue.test'
const frame = () => screen.getByTitle('Catalogue') as HTMLIFrameElement
const frames = () => document.querySelectorAll('iframe').length
const fromModule = (data: unknown, from: { origin?: string; source?: unknown } = {}) => postFromFrame(frame(), data, { origin: from.origin ?? ORIGIN, source: from.source })
const ready = () => fromModule(moduleMessage('ready', { module: 'catalogue', supportedVersions: [1], moduleVersion: '0.1.0' }))
const authsTo = (post: { mock: { calls: unknown[][] } }) => post.mock.calls.map(([data]) => data as { type: string; payload: { accessToken: string } }).filter((m) => m.type === 'auth')

/** The tokens the host asks the session for, for the Catalogue frame (Home's summaries ask for their own). */
function frameTokens(context: { session: { getModuleToken: (...args: never[]) => unknown } }) {
  const spy = vi.spyOn(context.session as { getModuleToken: (audience: string, scope?: string, options?: { fresh?: boolean }) => Promise<unknown> }, 'getModuleToken')
  return { get n() { return spy.mock.calls.filter(([, scope]) => scope === 'catalogue').length } }
}

/** Counts identity-api calls to one path. */
function count(path: string) {
  const seen = { n: 0 }
  server.events.on('request:start', ({ request }) => {
    if (new URL(request.url).pathname === path) seen.n += 1
  })
  return seen
}

afterEach(() => {
  vi.useRealTimers()
  server.events.removeAllListeners()
})

describe('the frame', () => {
  it('has the minimal sandbox, no referrer and only the feature its registry entry grants', async () => {
    await renderShell({ route: '/catalogue/queue' })
    const iframe = await screen.findByTitle('Catalogue')
    expect(iframe.getAttribute('sandbox')).toBe(IFRAME_SANDBOX)
    const tokens = IFRAME_SANDBOX.split(' ')
    expect(tokens).toEqual(['allow-scripts', 'allow-same-origin', 'allow-forms', 'allow-downloads'])
    for (const forbidden of ['allow-top-navigation', 'allow-top-navigation-by-user-activation', 'allow-popups', 'allow-popups-to-escape-sandbox', 'allow-modals']) expect(tokens).not.toContain(forbidden)
    expect(iframe.getAttribute('referrerpolicy')).toBe('no-referrer')
    // The test registry grants Catalogue what the real one grants Vendors: writing to the clipboard.
    expect(iframe.getAttribute('allow')).toBe('clipboard-write')
  })

  it('has no powerful features for a module whose entry grants none, even right after one that has', async () => {
    const { router } = await renderShell({ route: '/catalogue/queue' })
    const first = await screen.findByTitle('Catalogue')
    await act(() => router.navigate('/campaigns/drafts'))
    const second = await screen.findByTitle('Campaigns')
    expect(second).not.toBe(first)
    expect(second.getAttribute('allow')).toBe('')
  })

  it('takes no feature from the module’s manifest or from its messages', async () => {
    let read = 0
    server.use(
      http.get('https://campaigns.test/shazlo-module.json', () => {
        read += 1
        return HttpResponse.json({ v: 1, id: 'campaigns', title: 'Campaign desk', icon: 'megaphone', home: { label: 'Drafts', path: '/drafts', icon: 'file-text' }, links: [], allow: 'clipboard-write; camera', entry: { allow: 'camera' } })
      }),
    )
    await renderShell({ route: '/campaigns/drafts' })
    // The manifest has been read and used (its title), and gave the frame nothing.
    const iframe = await screen.findByTitle('Campaign desk')
    expect(read).toBeGreaterThan(0)
    for (const data of [
      { ...moduleMessage('ready', { module: 'campaigns', supportedVersions: [1], moduleVersion: '0.1.0', allow: 'camera' }), allow: 'camera' },
      moduleMessage('title', { path: '/drafts', title: 'Drafts', allow: 'clipboard-write' }),
    ])
      await act(async () => {
        postFromFrame(iframe as HTMLIFrameElement, data, { origin: 'https://campaigns.test' })
      })
    expect(screen.getByTitle('Campaign desk')).toBe(iframe)
    expect(iframe.getAttribute('allow')).toBe('')
  })

  it('has its listener up before it is given an address', async () => {
    const events: string[] = []
    const page = document.defaultView!
    const add = page.addEventListener.bind(page)
    vi.spyOn(page, 'addEventListener').mockImplementation(((type: string, listener: EventListener, options?: boolean | AddEventListenerOptions) => {
      if (type === 'message') events.push('listen')
      add(type, listener, options)
    }) as typeof page.addEventListener)
    const original = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'src')!
    Object.defineProperty(HTMLIFrameElement.prototype, 'src', {
      configurable: true,
      get() {
        return original.get!.call(this)
      },
      set(value: string) {
        events.push('src')
        original.set!.call(this, value)
      },
    })
    try {
      await renderShell({ route: '/catalogue/queue' })
      await screen.findByTitle('Catalogue')
    } finally {
      Object.defineProperty(HTMLIFrameElement.prototype, 'src', original)
    }
    expect(events.slice(0, 2)).toEqual(['listen', 'src'])
  })

  it('is never made for a module on the shell’s own origin, and no token is asked for', async () => {
    const { context } = await renderShell({ route: '/' })
    const tokens = frameTokens(context)
    const { render } = await import('@testing-library/react')
    const { ModuleHost } = await import('./ModuleHost')
    const { App } = await import('../app/App')
    const { createMemoryRouter } = await import('react-router')
    const { CrumbProvider } = await import('../app/crumbs')
    const own = resolveModule({ ...catalogue.entry, url: `${window.location.origin}/inside/`, origin: window.location.origin })
    const router = createMemoryRouter([{ path: '*', element: <CrumbProvider><ModuleHost module={own} /></CrumbProvider> }])
    const view = render(<App context={context} router={router} />)
    expect(await within(view.container).findByRole('heading', { name: 'Catalogue cannot be opened' })).toBeInTheDocument()
    expect(view.container.querySelector('iframe')).toBeNull()
    expect(tokens.n).toBe(0)
  })
})

describe('deep links stay inside the module', () => {
  const module = resolveModule(catalogue.entry, catalogue.manifest)

  it.each([
    ['/queue', 'https://catalogue.test/queue'],
    ['/sellers?status=applied', 'https://catalogue.test/sellers?status=applied'],
    ['/', 'https://catalogue.test/'],
  ])('loads %s on the module’s origin', (target, src) => {
    expect(frameSrc(module, target)).toBe(src)
  })

  it.each(['//evil.example/x', '/\\evil.example', '/../admins', '/%2e%2e/admins', '/a b', 'https://evil.example/', ''])('loads the module’s home page for %j', (target) => {
    expect(frameSrc(module, target)).toBe('https://catalogue.test/dashboard')
  })

  it('frames a typed address that tries to leave the module on the module’s own origin', async () => {
    await renderShell({ route: '/catalogue///evil.example/x' })
    const src = new URL((await screen.findByTitle('Catalogue')).getAttribute('src')!)
    expect(src.origin).toBe(ORIGIN)
  })
})

describe('trust', () => {
  it.each<[string, { origin?: string; source?: unknown }]>([
    ['another origin', { origin: 'https://evil.example' }],
    ['a look-alike origin', { origin: 'https://catalogue.test.evil.example' }],
    ['http instead of https', { origin: 'http://catalogue.test' }],
    ['the right origin from another window', { source: 'window' }],
    ['the right origin from no window', { source: null }],
  ])('ignores a ready from %s: no token is sent', async (_name, from) => {
    const { context } = await renderShell({ route: '/catalogue/queue' })
    const tokens = frameTokens(context)
    await screen.findByTitle('Catalogue')
    const post = vi.spyOn(frame().contentWindow!, 'postMessage')
    const source = 'source' in from ? (from.source === 'window' ? window : from.source) : undefined
    fromModule(moduleMessage('ready', { module: 'catalogue', supportedVersions: [1], moduleVersion: '0.1.0' }), { origin: from.origin, source })
    await new Promise((r) => setTimeout(r, 30))
    expect(post).not.toHaveBeenCalled()
    expect(tokens.n).toBe(0)
  })
})

describe('module tokens', () => {
  it('are kept for this module, and dropped when its page is left', async () => {
    const { router, context } = await renderShell({ route: '/catalogue/queue' })
    const exchanges = count('/v1/auth/token')
    await screen.findByTitle('Catalogue')
    const drop = vi.spyOn(context.session, 'dropModuleTokens')
    const post = vi.spyOn(frame().contentWindow!, 'postMessage')
    ready()
    await waitFor(() => expect(authsTo(post)).toHaveLength(1))
    await act(() => router.navigate('/admins'))
    await screen.findByRole('heading', { level: 1, name: 'Admins & roles' })
    expect(drop).toHaveBeenCalledWith('catalogue')
    const before = exchanges.n
    await act(() => router.navigate('/catalogue/queue'))
    await screen.findByTitle('Catalogue')
    const again = vi.spyOn(frame().contentWindow!, 'postMessage')
    ready()
    // The token was dropped with the page: coming back exchanges again.
    await waitFor(() => expect(authsTo(again)).toHaveLength(1))
    expect(exchanges.n).toBeGreaterThan(before)
  })

  it('are dropped on Try again, and the new frame gets a new one', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const { user, context } = await renderShell({ route: '/catalogue/queue' })
    const tokens = frameTokens(context)
    await screen.findByTitle('Catalogue')
    const drop = vi.spyOn(context.session, 'dropModuleTokens')
    act(() => vi.advanceTimersByTime(10_000))
    await user.click(await screen.findByRole('button', { name: 'Try again' }))
    expect(drop).toHaveBeenCalledWith('catalogue')
    ready()
    await waitFor(() => expect(tokens.n).toBe(1))
  })

  it('show the 403 page, with no frame, when identity-api says the roles do not allow the module', async () => {
    server.use(http.post('*/v1/auth/token', () => HttpResponse.json({ error: { code: 'audience_not_allowed', message: 'No', request_id: 'r' } }, { status: 403 })))
    await renderShell({ route: '/catalogue/queue' })
    await screen.findByTitle('Catalogue')
    ready()
    expect(await screen.findByRole('heading', { name: 'You do not have access to Catalogue' })).toBeInTheDocument()
    expect(frames()).toBe(0)
  })

  it('say why when identity-api does not know the module', async () => {
    server.use(http.post('*/v1/auth/token', () => HttpResponse.json({ error: { code: 'unknown_audience', message: 'No', request_id: 'r' } }, { status: 400 })))
    await renderShell({ route: '/catalogue/queue' })
    await screen.findByTitle('Catalogue')
    ready()
    expect(await screen.findByRole('heading', { name: 'Catalogue could not be opened' })).toBeInTheDocument()
    expect(screen.getByText(/not set up on the server yet/)).toBeInTheDocument()
    expect(frames()).toBe(0)
  })

  it('answer a flood of token:request with one new token', async () => {
    const { context } = await renderShell({ route: '/catalogue/queue' })
    const tokens = frameTokens(context)
    await screen.findByTitle('Catalogue')
    ready()
    await waitFor(() => expect(tokens.n).toBe(1))
    for (let i = 0; i < 100; i++) fromModule(moduleMessage('token:request', { reason: 'unauthorized' }))
    await waitFor(() => expect(tokens.n).toBe(2))
    await new Promise((r) => setTimeout(r, 50))
    expect(tokens.n).toBe(2)
  })

  it('answer no token:request before the module holds a token', async () => {
    const { context } = await renderShell({ route: '/catalogue/queue' })
    const tokens = frameTokens(context)
    await screen.findByTitle('Catalogue')
    fromModule(moduleMessage('token:request', { reason: 'unauthorized' }))
    await new Promise((r) => setTimeout(r, 30))
    expect(tokens.n).toBe(0)
  })

  it('a replayed ready gets the token it holds: no exchange, and the backoff after a failed refresh carries on', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const { context } = await renderShell({ route: '/catalogue/queue' })
    const tokens = frameTokens(context)
    await screen.findByTitle('Catalogue')
    const post = vi.spyOn(frame().contentWindow!, 'postMessage')
    ready()
    await waitFor(() => expect(authsTo(post)).toHaveLength(1))
    // identity-api starts failing; a refresh fails and is to be tried again in 5 seconds.
    server.use(http.post('*/v1/auth/token', () => HttpResponse.json({ error: { code: 'internal_error', message: 'Down', request_id: 'r' } }, { status: 500 })))
    fromModule(moduleMessage('token:request', { reason: 'unauthorized' }))
    await waitFor(() => expect(tokens.n).toBe(2))
    // Ready again, many times: each gets the held token, and none asks identity-api.
    for (let i = 0; i < 5; i++) ready()
    await waitFor(() => expect(authsTo(post)).toHaveLength(6))
    expect(new Set(authsTo(post).map((m) => m.payload.accessToken)).size).toBe(1)
    expect(tokens.n).toBe(2)
    // The backoff runs on its own clock: the next try is at 5 seconds, not sooner.
    await act(() => vi.advanceTimersByTimeAsync(4_000))
    expect(tokens.n).toBe(2)
    await act(() => vi.advanceTimersByTimeAsync(1_500))
    await waitFor(() => expect(tokens.n).toBe(3))
  })
})

describe('what a module says is shown as plain text, cut to size', () => {
  it('caps a long title in the crumb and the tab title, on one line', async () => {
    await renderShell({ route: '/catalogue/queue' })
    await screen.findByTitle('Catalogue')
    ready()
    fromModule(moduleMessage('title', { path: '/queue', title: 'W'.repeat(200) }))
    const crumbs = screen.getByRole('navigation', { name: 'Breadcrumb' })
    await waitFor(() => expect(crumbs).toHaveTextContent('W'.repeat(119) + '…'))
    expect(crumbs).not.toHaveTextContent('W'.repeat(121))
    expect(document.title.startsWith(`${'W'.repeat(119)}… · Catalogue`)).toBe(true)
  })

  it('shows a toast of many lines as three, and refuses one that looks like markup', async () => {
    await renderShell({ route: '/catalogue/queue' })
    await screen.findByTitle('Catalogue')
    ready()
    fromModule(moduleMessage('toast', { level: 'info', message: '<img src=x onerror=alert(1)>' }))
    fromModule(moduleMessage('toast', { level: 'info', message: 'one\ntwo\nthree\nfour\nfive' }))
    const toast = await screen.findByText((_, el) => el?.classList.contains('MuiSnackbarContent-message') === true)
    expect(toast.textContent).toBe('one\ntwo\nthree…')
    expect(document.querySelector('img[src="x"]')).toBeNull()
    expect(getComputedStyle(toast).overflowWrap).toBe('anywhere')
  })

  it('shows a fatal error’s message as capped text, with Try again', async () => {
    await renderShell({ route: '/catalogue/queue' })
    await screen.findByTitle('Catalogue')
    ready()
    fromModule(moduleMessage('error', { code: 'boom', message: `${'x'.repeat(400)}`, fatal: true }))
    const heading = await screen.findByRole('heading', { name: 'Catalogue did not load' })
    const alert = heading.closest<HTMLElement>('[role="alert"]')!
    expect(alert).toHaveTextContent(`${'x'.repeat(299)}…`)
    expect(alert).not.toHaveTextContent('x'.repeat(301))
    expect(within(alert).getByRole('button', { name: 'Try again' })).toBeInTheDocument()
    // The token exchange that `ready` started finishes after the error: the module stays stopped.
    await new Promise((r) => setTimeout(r, 100))
    expect(screen.getByRole('heading', { name: 'Catalogue did not load' })).toBeInTheDocument()
  })

  it('moduleText keeps the first lines and characters, and marks the cut', () => {
    expect(moduleText('Saved.', MODULE_TEXT.toast)).toBe('Saved.')
    expect(moduleText('  a\n\n  b  \nc\nd', { maxLength: 100, maxLines: 2 })).toBe('a\nb…')
    expect(moduleText('abcdef', { maxLength: 4, maxLines: 1 })).toBe('abc…')
    expect(moduleText('tab\there', MODULE_TEXT.title)).toBe('tab here')
  })
})

// ADR 0001 §7: a fatal error stops that load for good. Its frame stays (hidden under the error panel)
// until Try again, so nothing of the load may keep running.
describe('a module that stopped on a fatal error', () => {
  async function stopped({ route = '/catalogue/queue', page }: { route?: string; page?: { path: string; title: string } } = {}) {
    document.title = ''
    const shell = await renderShell({ route })
    const tokens = frameTokens(shell.context)
    await screen.findByTitle('Catalogue')
    const post = vi.spyOn(frame().contentWindow!, 'postMessage')
    const drop = vi.spyOn(shell.context.session, 'dropModuleTokens')
    ready()
    await waitFor(() => expect(authsTo(post)).toHaveLength(1))
    if (page) {
      fromModule(moduleMessage('title', page))
      await waitFor(() => expect(document.title).toBe(`${page.title} · Catalogue · Shazlo One`))
    }
    fromModule(moduleMessage('error', { code: 'boom', message: 'Broken', fatal: true }))
    await screen.findByRole('heading', { name: 'Catalogue did not load' })
    return { ...shell, tokens, post, drop }
  }

  const onSellerPage = { route: '/catalogue/sellers/s_kalki', page: { path: '/sellers/s_kalki', title: 'Kalki Studio' } }

  it('puts the module’s own name back in the tab title, and a title it sends afterwards changes nothing', async () => {
    const { router } = await stopped(onSellerPage)
    // The error panel is up: the tab no longer names the seller whose page failed.
    expect(document.title).toBe('Catalogue · Shazlo One')
    fromModule(moduleMessage('title', { path: '/sellers/s_other', title: 'Other Seller' }))
    await new Promise((r) => setTimeout(r, 50))
    expect(document.title).toBe('Catalogue · Shazlo One')
    expect(router.state.location.pathname).toBe('/catalogue/sellers/s_kalki')
  })

  it('cannot sign the admin out afterwards', async () => {
    const logouts = count('/v1/auth/logout')
    const { context, router } = await stopped()
    fromModule(moduleMessage('logout', {}))
    await new Promise((r) => setTimeout(r, 100))
    expect(context.session.get().status).toBe('signed_in')
    expect(router.state.location.pathname).toBe('/catalogue/queue')
    expect(logouts.n).toBe(0)
    expect(screen.getByRole('heading', { name: 'Catalogue did not load' })).toBeInTheDocument()
  })

  it('shows no toast it sends afterwards', async () => {
    await stopped()
    fromModule(moduleMessage('toast', { level: 'info', message: 'Saved after all.' }))
    await new Promise((r) => setTimeout(r, 50))
    expect(screen.queryByText('Saved after all.')).toBeNull()
  })

  it('is loaded afresh by Try again, which works as before', async () => {
    const { user, tokens } = await stopped(onSellerPage)
    await user.click(screen.getByRole('button', { name: 'Try again' }))
    const fresh = (await screen.findByTitle('Catalogue')) as HTMLIFrameElement
    const post = vi.spyOn(fresh.contentWindow!, 'postMessage')
    ready()
    await waitFor(() => expect(authsTo(post)).toHaveLength(1))
    expect(tokens.n).toBe(2)
    fromModule(moduleMessage('title', { path: '/sellers/s_kalki', title: 'Kalki Studio' }))
    await waitFor(() => expect(document.title).toBe('Kalki Studio · Catalogue · Shazlo One'))
  })

  it('does not sign the admin out when the token it was sent runs out', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const { context, router, tokens } = await stopped()
    // Past the end of the module's token (5 minutes), with the identity token still good.
    await act(() => vi.advanceTimersByTimeAsync(330_000))
    expect(context.session.get().status).toBe('signed_in')
    expect(router.state.location.pathname).toBe('/catalogue/queue')
    expect(screen.getByRole('heading', { name: 'Catalogue did not load' })).toBeInTheDocument()
    // A ready from it now, with nothing good held, starts no exchange either.
    ready()
    await act(() => vi.advanceTimersByTimeAsync(1_000))
    expect(tokens.n).toBe(1)
  })

  it('gets no token again: not for a token:request, a replayed ready or new roles, and none is kept for it', async () => {
    const { context, tokens, post, drop } = await stopped()
    expect(drop).toHaveBeenCalledWith('catalogue')
    fromModule(moduleMessage('token:request', { reason: 'unauthorized' }))
    // Not even an exchange whose answer would be thrown away.
    ready()
    const admin = context.session.get().admin!
    act(() => context.session.signIn({ access_token: context.session.accessToken()!, expires_in: 900, must_change_password: false, admin: { ...admin, roles: [...admin.roles, 'vendor_reviewer'] } }))
    await new Promise((r) => setTimeout(r, 100))
    expect(tokens.n).toBe(1)
    expect(authsTo(post)).toHaveLength(1)
  })
})

describe('a laptop that slept past the end of the module’s token', () => {
  // On waking, the refresh and the end of the token are both overdue: the clock has jumped and the
  // timers fire together. The refresh has not had its chance yet.
  async function wake() {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const { context, router } = await renderShell({ route: '/catalogue/queue' })
    await screen.findByTitle('Catalogue')
    const post = vi.spyOn(frame().contentWindow!, 'postMessage')
    ready()
    await waitFor(() => expect(authsTo(post)).toHaveLength(1))
    vi.setSystemTime(Date.now() + 8 * 3_600_000)
    return { context, router, post }
  }

  it('stays signed in when the token can be replaced after all', async () => {
    let answer = () => {}
    const gate = new Promise<void>((resolve) => { answer = resolve })
    const { context, router, post } = await wake()
    server.use(http.post('*/v1/auth/token', async () => { await gate }))
    act(() => vi.advanceTimersByTime(301_000))
    expect(context.session.get().status).toBe('signed_in')
    answer()
    await waitFor(() => expect(authsTo(post).length).toBeGreaterThan(1))
    await act(() => vi.advanceTimersByTimeAsync(60_000))
    expect(context.session.get().status).toBe('signed_in')
    expect(router.state.location.pathname).toBe('/catalogue/queue')
    expect(frames()).toBe(1)
  })

  it('gives the network half a minute to come back', async () => {
    let online = false
    const { context, post } = await wake()
    server.use(http.post('*/v1/auth/token', () => (online ? undefined : HttpResponse.error())))
    await act(() => vi.advanceTimersByTimeAsync(301_000))
    expect(context.session.get().status).toBe('signed_in')
    online = true
    await act(() => vi.advanceTimersByTimeAsync(20_000))
    await waitFor(() => expect(authsTo(post).length).toBeGreaterThan(1))
    await act(() => vi.advanceTimersByTimeAsync(60_000))
    expect(context.session.get().status).toBe('signed_in')
  })

  it('ends the session when it still cannot be replaced', async () => {
    const { context, router } = await wake()
    server.use(http.post('*/v1/auth/token', () => HttpResponse.error()))
    await act(() => vi.advanceTimersByTimeAsync(340_000))
    await waitFor(() => expect(context.session.get()).toMatchObject({ status: 'signed_out', reason: 'expired' }))
    expect(router.state.location.pathname).toBe('/sign-in')
  })
})

describe('a token that could not be replaced while the laptop was awake', () => {
  it('ends the session when it runs out, with no more time', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const { context } = await renderShell({ route: '/catalogue/queue' })
    await screen.findByTitle('Catalogue')
    const post = vi.spyOn(frame().contentWindow!, 'postMessage')
    ready()
    await waitFor(() => expect(authsTo(post)).toHaveLength(1))
    server.use(http.post('*/v1/auth/token', () => HttpResponse.error()))
    await act(() => vi.advanceTimersByTimeAsync(290_000))
    expect(context.session.get().status).toBe('signed_in')
    await act(() => vi.advanceTimersByTimeAsync(12_000))
    expect(context.session.get()).toMatchObject({ status: 'signed_out', reason: 'expired' })
  })
})

describe('a module’s logout', () => {
  it('removes the frame at once and signs out once, however often it is sent', async () => {
    const logouts = count('/v1/auth/logout')
    const { router } = await renderShell({ route: '/catalogue/queue' })
    await screen.findByTitle('Catalogue')
    ready()
    const logout = moduleMessage('logout', {})
    const iframe = frame()
    postFromFrame(iframe, logout, { origin: ORIGIN })
    expect(frames()).toBe(0)
    postFromFrame(iframe, moduleMessage('logout', {}), { origin: ORIGIN })
    postFromFrame(iframe, logout, { origin: ORIGIN })
    await waitFor(() => expect(router.state.location.pathname).toBe('/sign-in'))
    expect(logouts.n).toBe(1)
  })
})

describe('the shell and the module move together', () => {
  const navigates = (post: { mock: { calls: unknown[][] } }) => post.mock.calls.map(([data]) => data as { type: string; payload: { path: string } }).filter((m) => m.type === 'navigate').map((m) => m.payload.path)

  async function open() {
    const shell = await renderShell({ route: '/catalogue/queue' })
    await screen.findByTitle('Catalogue')
    const post = vi.spyOn(frame().contentWindow!, 'postMessage')
    ready()
    await waitFor(() => expect(authsTo(post)).toHaveLength(1))
    fromModule(moduleMessage('title', { path: '/queue', title: 'Queue' }))
    return { ...shell, post }
  }

  it('never sends the module back to a page it has just passed through', async () => {
    const { router, post } = await open()
    // One by one, each drawn before the next: a page that sends the admin on, as a redirect does.
    for (const path of ['/review/product/p1', '/review/product/p2', '/sellers']) {
      fromModule(moduleMessage('title', { path, title: 'Page' }))
      fromModule(moduleMessage('title', { path: `${path}?tab=2`, title: 'Page' }))
    }
    await waitFor(() => expect(router.state.location.pathname + router.state.location.search).toBe('/catalogue/sellers?tab=2'))
    expect(navigates(post)).toEqual([])
  })

  it('keeps the page the admin has just picked, whatever the module says before it hears of it', async () => {
    const { router, post } = await open()
    act(() => {
      void router.navigate('/catalogue/sellers')
      fromModule(moduleMessage('title', { path: '/review/product/p1', title: 'Product' }))
    })
    await waitFor(() => expect(navigates(post)).toEqual(['/sellers']))
    expect(router.state.location.pathname).toBe('/catalogue/sellers')
    fromModule(moduleMessage('title', { path: '/sellers', title: 'Sellers' }))
    expect(router.state.location.pathname).toBe('/catalogue/sellers')
    expect(navigates(post)).toEqual(['/sellers'])
  })

  it('does not call the admin back when they leave for a page of the shell', async () => {
    const { router } = await open()
    act(() => {
      void router.navigate('/admins')
      fromModule(moduleMessage('title', { path: '/review/product/p1', title: 'Product' }))
    })
    expect(await screen.findByRole('heading', { level: 1, name: 'Admins & roles' })).toBeInTheDocument()
    expect(router.state.location.pathname).toBe('/admins')
  })

  it('sends it the page the admin picked, once, and the page Back leads to', async () => {
    const { router, post } = await open()
    fromModule(moduleMessage('title', { path: '/review/product/p1', title: 'Product' }))
    await waitFor(() => expect(router.state.location.pathname).toBe('/catalogue/review/product/p1'))
    await act(() => router.navigate('/catalogue/sellers'))
    expect(navigates(post)).toEqual(['/sellers'])
    fromModule(moduleMessage('title', { path: '/sellers', title: 'Sellers' }))
    // The entry behind this one was written while following the module; Back to it is the admin's move.
    await act(() => router.navigate(-1))
    await waitFor(() => expect(navigates(post)).toEqual(['/sellers', '/review/product/p1']))
  })
})

describe('focus', () => {
  it('moves to the page heading when the admin moves to another page, not on the first one', async () => {
    const { router } = await renderShell({ route: '/' })
    const home = await screen.findByRole('heading', { level: 1 })
    expect(home).not.toHaveFocus()
    await act(() => router.navigate('/admins'))
    const admins = await screen.findByRole('heading', { level: 1, name: 'Admins & roles' })
    await waitFor(() => expect(admins).toHaveFocus())
  })

  it('stays put while the module moves between its own pages', async () => {
    const { router } = await renderShell({ route: '/catalogue/queue' })
    await screen.findByTitle('Catalogue')
    ready()
    const outside = document.createElement('button')
    document.body.append(outside)
    outside.focus()
    fromModule(moduleMessage('title', { path: '/review/product/p1', title: 'Product' }))
    await waitFor(() => expect(router.state.location.pathname).toBe('/catalogue/review/product/p1'))
    expect(outside).toHaveFocus()
    outside.remove()
  })
})
