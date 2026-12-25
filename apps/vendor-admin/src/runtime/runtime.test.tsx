import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { act, screen, waitFor } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { lazy, useState } from 'react'
import { createMemoryRouter } from 'react-router'
import { describe, expect, it, vi } from 'vitest'
import { routes } from '../app/routes'
import { fakeShell, renderModule, SHELL_ORIGIN, shellMessage, VENDOR_API_URL } from '../test/render'
import { server } from '../test/server'
import { useModuleTitle } from './runtime'

// The panels on the module's light page carry the new wordmark in navy, tagged "One".
function expectNavyLogo() {
  const mark = screen.getByRole('img', { name: 'Shazlo' })
  expect(mark).toHaveAttribute('data-tone', 'navy')
  expect(mark.parentElement).toHaveTextContent(/^One$/)
}

describe('module runtime (ADR 0001, module side)', () => {
  it('says ready with its versions before anything else, and renders only after auth', async () => {
    const shell = fakeShell({ autoAuth: false })
    renderModule({ shell })
    expect(shell.sent[0]).toMatchObject({ type: 'ready', payload: { module: 'vendor-admin', supportedVersions: [1] } })
    expect(screen.getByRole('status', { name: 'Connecting to Shazlo One' })).toBeInTheDocument()
    shell.deliver(shell.auth(shell.sent[0]!.id))
    expect(await screen.findByRole('heading', { level: 1, name: 'Review queue' })).toBeInTheDocument()
  })

  it('tells the shell each page title and path', async () => {
    const { shell } = renderModule({ route: '/publishing' })
    await waitFor(() => expect(shell.titles()).toContainEqual({ path: '/publishing', title: 'Publishing to the app' }))
  })

  it('follows navigate from the shell', async () => {
    const { shell, router } = renderModule({ route: '/queue' })
    await screen.findByRole('heading', { level: 1, name: 'Review queue' })
    shell.navigate('/vendors')
    await waitFor(() => expect(router.state.location.pathname).toBe('/vendors'))
    // The shell has its own history entry for this page. One more in the frame would be a Back that does nothing.
    expect(router.state.historyAction).toBe('REPLACE')
  })

  it('names only the page it is on, not one still drawn while the next gets ready', async () => {
    // A page whose own name arrives late, and one that takes a moment to draw.
    let named = (_name: string) => {}
    let drawn = () => {}
    const loading = new Promise<void>((resolve) => (drawn = resolve))
    const First = () => {
      const [name, setName] = useState('First')
      named = setName
      useModuleTitle(name)
      return <h1>{name}</h1>
    }
    const Second = lazy(async () => {
      await loading
      return {
        default: function Drawn() {
          useModuleTitle('Second')
          return <h1>Second</h1>
        },
      }
    })
    const router = createMemoryRouter([{ element: routes[0]!.element, children: [{ path: '/first', element: <First /> }, { path: '/second', element: <Second /> }] }], { initialEntries: ['/first'] })
    const { shell } = renderModule({ router })
    await waitFor(() => expect(shell.titles()).toContainEqual({ path: '/first', title: 'First' }))
    shell.navigate('/second')
    expect(router.state.location.pathname).toBe('/second')
    // A press is answered at once: the page before gives way to a loading one.
    expect(await screen.findByRole('status', { name: 'Loading' })).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'First' })).toBeNull()
    act(() => named('First, by its real name'))
    expect(shell.titles()).not.toContainEqual({ path: '/first', title: 'First, by its real name' })
    await act(async () => drawn())
    await waitFor(() => expect(shell.titles().at(-1)).toEqual({ path: '/second', title: 'Second' }))
  })

  it('asks the shell for a new token on 401, then retries with it', async () => {
    let calls = 0
    server.use(
      http.get(`${VENDOR_API_URL}/v1/admin/queue`, ({ request }) => {
        calls += 1
        if (calls === 1) return HttpResponse.json({ error: { code: 'unauthorized', message: 'Expired', request_id: 'r' } }, { status: 401 })
        expect(request.headers.get('authorization')).toMatch(/^Bearer mock\.vendor-api\./)
        return HttpResponse.json({ items: [], total: 0, limit: 50, offset: 0, counts: { all: 0, product: 0, brand_page: 0, application: 0 }, vendors: [] })
      }),
    )
    // The review queue loads on open, so its first call meets the 401.
    const { shell } = renderModule({ route: '/queue' })
    await waitFor(() => expect(shell.sent.some((m) => m.type === 'token:request')).toBe(true))
    await waitFor(() => expect(calls).toBe(2))
  })

  it('ignores an auth older than the token it holds', async () => {
    const shell = fakeShell()
    renderModule({ shell })
    await screen.findByRole('heading', { level: 1, name: 'Review queue' })
    shell.deliver(shell.auth(undefined, -3600))
    expect(screen.getByRole('heading', { level: 1, name: 'Review queue' })).toBeInTheDocument()
  })

  it('stops when the shell sends an error, and explains', async () => {
    const shell = fakeShell()
    renderModule({ shell })
    await screen.findByRole('heading', { level: 1, name: 'Review queue' })
    shell.deliver(shellMessage('error', { code: 'version_unsupported', message: 'No' }))
    expect(await screen.findByRole('heading', { name: 'Your session ended' })).toBeInTheDocument()
    expectNavyLogo()
  })

  it('asks for a new token before it gives up on one that ran out while the laptop slept', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const shell = fakeShell()
      renderModule({ shell })
      const heading = await screen.findByRole('heading', { level: 1, name: 'Review queue' })
      vi.setSystemTime(Date.now() + 8 * 3_600_000)
      await act(() => vi.advanceTimersByTimeAsync(31_000))
      expect(shell.sent.filter((m) => m.type === 'token:request').map((m) => m.payload)).toEqual([{ reason: 'expired' }])
      // The same page, not one drawn again: what was typed on it is still there.
      expect(heading).toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  // The shell gives the network half a minute after a sleep (ADR 0001): the page is not taken down before that.
  it('keeps the page after a sleep while the shell is still getting the next token, but not for ever', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const shell = fakeShell({ autoAuth: false })
      renderModule({ shell })
      await waitFor(() => expect(shell.sent).toHaveLength(1))
      shell.deliver(shell.auth(shell.sent[0]!.id))
      const heading = await screen.findByRole('heading', { level: 1, name: 'Review queue' })
      vi.setSystemTime(Date.now() + 8 * 3_600_000)
      await act(() => vi.advanceTimersByTimeAsync(40_000))
      expect(heading).toBeInTheDocument()
      expect(screen.queryByRole('heading', { name: 'Your session ended' })).toBeNull()
      await act(() => vi.advanceTimersByTimeAsync(30_000))
      expect(await screen.findByRole('heading', { name: 'Your session ended' })).toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  it('says the session ended when the shell does not answer', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const shell = fakeShell({ autoAuth: false })
      renderModule({ shell })
      await waitFor(() => expect(shell.sent).toHaveLength(1))
      shell.deliver(shell.auth(shell.sent[0]!.id))
      await screen.findByRole('heading', { level: 1, name: 'Review queue' })
      await act(() => vi.advanceTimersByTimeAsync(300_000 + 30_000 + 45_000))
      expect(await screen.findByRole('heading', { name: 'Your session ended' })).toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  // The shell takes a title of 1 to 200 characters with nothing that looks like HTML, and drops one that
  // is not: the page would have no name there, and its address would stay the page before.
  it.each([
    ['one with tags', 'Kurta <new> <b>2026</b>', 'Kurta 2026'],
    ['a long one', 'Kurta '.repeat(60), `${'Kurta '.repeat(60).slice(0, 199).trim()}…`],
    ['one with a line break', 'Kurta\nIndigo', 'Kurta Indigo'],
    ['one that is nothing but a tag', '<kurta>', 'Vendors'],
  ])('sends the shell a title it can take for %s', async (_what, name, title) => {
    const Named = () => {
      useModuleTitle(name)
      return <h1>Named</h1>
    }
    const router = createMemoryRouter([{ element: routes[0]!.element, children: [{ path: '/named', element: <Named /> }] }], { initialEntries: ['/named'] })
    const { shell } = renderModule({ router })
    await waitFor(() => expect(shell.titles()).toContainEqual({ path: '/named', title }))
  })

  it('outside Shazlo One, points people to it instead of loading', () => {
    renderModule({ shell: fakeShell({ framed: false }) })
    expect(screen.getByRole('heading', { name: 'Open this in Shazlo One' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Open Shazlo One' })).toHaveAttribute('href', expect.stringContaining('http://localhost:5192/vendors'))
    expectNavyLogo()
  })

  // The protocol client (@shazlo/shell-protocol) checks every message before the module sees it.
  it('ignores an auth from another origin or another window, and keeps waiting', async () => {
    const shell = fakeShell({ autoAuth: false })
    renderModule({ shell })
    const ready = shell.sent[0]!
    shell.deliver(shell.auth(ready.id), { origin: 'https://evil.example' })
    shell.deliver(shell.auth(ready.id), { source: {} })
    shell.deliver(shell.auth(ready.id), { origin: `${SHELL_ORIGIN}.evil.example` })
    await new Promise((r) => setTimeout(r, 20))
    expect(screen.getByRole('status', { name: 'Connecting to Shazlo One' })).toBeInTheDocument()
    shell.deliver(shell.auth(ready.id))
    expect(await screen.findByRole('heading', { level: 1, name: 'Review queue' })).toBeInTheDocument()
  })

  it('ignores a malformed auth: a token in milliseconds, no token, extra fields never reach it', async () => {
    const shell = fakeShell({ autoAuth: false })
    renderModule({ shell })
    const ready = shell.sent[0]!
    const good = shell.auth(ready.id)
    shell.deliver({ ...good, payload: { ...good.payload, expiresAt: Date.now() + 300_000 } })
    shell.deliver({ ...good, payload: { ...good.payload, accessToken: '' } })
    shell.deliver({ ...good, id: 'not-a-uuid' })
    shell.deliver({ ...good, protocol: 'other' })
    await new Promise((r) => setTimeout(r, 20))
    expect(screen.getByRole('status', { name: 'Connecting to Shazlo One' })).toBeInTheDocument()
  })

  it('posts only to the exact shell origin', async () => {
    const { shell } = renderModule({ route: '/publishing' })
    await waitFor(() => expect(shell.titles()).toContainEqual({ path: '/publishing', title: 'Publishing to the app' }))
    expect(shell.sent.every((m) => m.protocol === 'shazlo-one' && /^[0-9a-f-]{36}$/.test(m.id))).toBe(true)
  })

  it('asks for a new token at most once every 30 seconds, however many calls fail', async () => {
    let calls = 0
    server.use(
      http.get(`${VENDOR_API_URL}/v1/admin/queue`, () => {
        calls += 1
        return HttpResponse.json({ error: { code: 'unauthorized', message: 'Expired', request_id: 'r' } }, { status: 401 })
      }),
    )
    const { shell } = renderModule({ route: '/queue' })
    await waitFor(() => expect(calls).toBeGreaterThanOrEqual(2))
    await new Promise((r) => setTimeout(r, 50))
    expect(shell.sent.filter((m) => m.type === 'token:request')).toHaveLength(1)
  })

  // ADR 0001 §3: the token comes from the shell's `auth` message and from nowhere else, and lives in memory.
  describe('auth only through postMessage', () => {
    it('takes no token from the URL: one in the query string or hash is not auth', async () => {
      const shell = fakeShell({ autoAuth: false })
      const calls: string[] = []
      const record = ({ request }: { request: Request }) => void calls.push(request.url)
      server.events.on('request:start', record)
      try {
        renderModule({ shell, route: '/queue?token=from-the-url&access_token=x#access_token=y' })
        await new Promise((r) => setTimeout(r, 300))
      } finally {
        server.events.removeListener('request:start', record)
      }
      // Nothing was sent to vendor-api with a token from the address, and the module still waits.
      expect(calls.filter((url) => url.startsWith(VENDOR_API_URL))).toEqual([])
      expect(screen.getByRole('status', { name: 'Connecting to Shazlo One' })).toBeInTheDocument()
      expect(screen.queryByRole('heading', { level: 1, name: 'Review queue' })).not.toBeInTheDocument()
    })

    it('has no sign-in screen: it waits for the shell and offers no field for a password or token', () => {
      renderModule({ shell: fakeShell({ autoAuth: false }) })
      expect(screen.queryByLabelText(/password|token|email/i)).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: /sign in|log in|login/i })).not.toBeInTheDocument()
      expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
    })

    it('keeps the token in memory only: nothing in web storage, a cookie or the address after auth', async () => {
      const { shell } = renderModule({ route: '/queue' })
      await screen.findByRole('heading', { level: 1, name: 'Review queue' })
      const token = (shell.auth().payload as { accessToken: string }).accessToken.split('.')[0]!
      expect(localStorage.length).toBe(0)
      expect(sessionStorage.length).toBe(0)
      expect(document.cookie).toBe('')
      expect(window.location.href).not.toContain(token)
    })

    it('sends the shell’s token only as a bearer header, and no cookie, to vendor-api', async () => {
      // The requests as the module hands them to fetch (MSW's own events rebuild the request and lose
      // its `credentials`). The API client takes fetch when it is created, so spy before rendering.
      const send = vi.spyOn(globalThis, 'fetch')
      renderModule({ route: '/queue' })
      // The queue's page loads lazily; a cold first render can take more than findByRole's second.
      await screen.findByRole('heading', { level: 1, name: 'Review queue' }, { timeout: 10_000 })
      const seen = send.mock.calls.map(([input, init]) => new Request(input, init)).filter((request) => request.url.startsWith(VENDOR_API_URL))
      expect(seen.length).toBeGreaterThan(0)
      for (const request of seen) {
        // vendor-api is another origin, so `same-origin` sends no cookie to it.
        expect(request.credentials).toBe('same-origin')
        const authorization = request.headers.get('authorization')
        expect(authorization).toMatch(/^Bearer mock\.vendor-api\./)
        // Never in the address: neither the token itself nor a parameter that carries one.
        const token = authorization!.slice('Bearer '.length)
        expect(request.url).not.toContain(token)
        expect(request.url).not.toContain(encodeURIComponent(token))
        expect([...new URL(request.url).searchParams.keys()].filter((key) => /token|auth|jwt|bearer/i.test(key))).toEqual([])
      }
    })

    it('opened directly, says hello to no one, calls nothing and takes no auth', async () => {
      const shell = fakeShell({ framed: false })
      // This module's own fetch (the client takes it when created): MSW's events would also report a
      // request left over from the test before.
      const send = vi.spyOn(globalThis, 'fetch')
      renderModule({ shell })
      shell.deliver(shell.auth())
      await new Promise((r) => setTimeout(r, 300))
      const calls = send.mock.calls.map(([input, init]) => new Request(input, init).url)
      send.mockRestore()
      expect(shell.sent).toEqual([])
      expect(calls.filter((url) => url.startsWith(VENDOR_API_URL))).toEqual([])
      expect(screen.getByRole('heading', { name: 'Open this in Shazlo One' })).toBeInTheDocument()
      expect(screen.queryByRole('heading', { level: 1, name: 'Review queue' })).not.toBeInTheDocument()
    })

    // The browser refuses this framing (frame-ancestors); if it ever did not, the module would still
    // speak only to the shell's exact origin and accept nothing from the page that framed it.
    it('framed by a page on another origin, posts only to the shell’s origin and ignores that page', async () => {
      const targets: string[] = []
      const framer = { postMessage: (_data: unknown, targetOrigin: string) => void targets.push(targetOrigin) }
      const moduleWindow = Object.assign(new EventTarget(), { parent: framer })
      const shell = fakeShell({ autoAuth: false })
      const calls: string[] = []
      const record = ({ request }: { request: Request }) => void calls.push(request.url)
      server.events.on('request:start', record)
      try {
        renderModule({ shell: { ...shell, host: { framed: true, shellOrigin: SHELL_ORIGIN, window: moduleWindow as unknown as Window } } })
        const auth = shell.auth()
        for (const origin of ['https://evil.example', SHELL_ORIGIN]) {
          // From the framing page: another origin, or the shell's origin claimed by another window.
          const event = new MessageEvent('message', { data: auth })
          Object.defineProperty(event, 'origin', { value: origin })
          Object.defineProperty(event, 'source', { value: origin === SHELL_ORIGIN ? {} : framer })
          act(() => void moduleWindow.dispatchEvent(event))
        }
        await new Promise((r) => setTimeout(r, 300))
      } finally {
        server.events.removeListener('request:start', record)
      }
      expect(targets.length).toBeGreaterThan(0)
      expect(new Set(targets)).toEqual(new Set([SHELL_ORIGIN]))
      expect(calls.filter((url) => url.startsWith(VENDOR_API_URL))).toEqual([])
      expect(screen.getByRole('status', { name: 'Connecting to Shazlo One' })).toBeInTheDocument()
    })

    it('never reaches for web storage or cookies in its own code', () => {
      const root = join(__dirname, '..')
      const walk = (dir: string): string[] =>
        readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
          const path = join(dir, e.name)
          if (e.isDirectory()) return e.name === 'test' ? [] : walk(path)
          return /\.tsx?$/.test(e.name) && !/\.test\.tsx?$|\.d\.ts$/.test(e.name) ? [path] : []
        })
      const offenders = walk(root).filter((f) => /localStorage|sessionStorage|document\.cookie|indexedDB/.test(readFileSync(f, 'utf8')))
      expect(offenders).toEqual([])
    })
  })

  it('refuses to start with a shell origin that is not one exact origin', () => {
    const shell = fakeShell()
    renderModule({ shell: { ...shell, host: { ...shell.host, shellOrigin: '*' } } })
    expect(screen.getByRole('heading', { name: 'This module is not set up correctly' })).toBeInTheDocument()
    expect(shell.sent).toEqual([])
  })
})
