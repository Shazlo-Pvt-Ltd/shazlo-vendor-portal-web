import { http, HttpResponse } from 'msw'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { DEMO_ADMIN } from '../mocks/identity'
import { IDENTITY_URL } from '../test/render'
import { resetMocks, server } from '../test/server'
import { createAppContext } from './context'

// The session store against identity-api's refresh rules (services/identity-api/README.md).
const envelope = (code: string, message = code) => ({ error: { code, message, request_id: 'r' } })

async function signedIn() {
  const { identityDb } = resetMocks()
  const context = createAppContext({ identityUrl: IDENTITY_URL, channel: null })
  context.session.signIn(await context.identity.call((c) => c.POST('/v1/auth/login', { body: DEMO_ADMIN })))
  return { context, identityDb }
}

describe('session restore and renewal', () => {
  it('restores the session from the refresh cookie on load', async () => {
    const { context } = await signedIn()
    const fresh = createAppContext({ identityUrl: IDENTITY_URL, channel: null })
    expect(await fresh.session.renew()).toBe(true)
    expect(fresh.session.get()).toMatchObject({ status: 'signed_in', admin: { email: DEMO_ADMIN.email } })
    context.session.close()
    fresh.session.close()
  })

  it('asks the browser to finish the refresh though the page goes only on a page load; a held session can still give it up', async () => {
    const fetched = vi.spyOn(globalThis, 'fetch')
    onTestFinished(() => fetched.mockRestore())
    const { context } = await signedIn()
    context.session.close()
    const fresh = createAppContext({ identityUrl: IDENTITY_URL, channel: null })
    fetched.mockClear()
    expect(await fresh.session.renew()).toBe(true)
    expect(await fresh.session.renew()).toBe(true)
    expect(fetched.mock.calls.map(([request]) => (request as Request).keepalive)).toEqual([true, false])
    fresh.session.close()
  })

  it('a call answered 401 after another admin signed in on the page is not sent again as them', async () => {
    const { context } = await signedIn()
    let answer = () => {}
    const gate = new Promise<void>((resolve) => { answer = resolve })
    const sent: Array<string | null> = []
    server.use(
      http.get('*/v1/me', async ({ request }) => {
        sent.push(request.headers.get('Authorization'))
        await gate
        return HttpResponse.json(envelope('unauthorized'), { status: 401 })
      }),
    )
    const call = expect(context.identity.call((c) => c.GET('/v1/me'))).rejects.toMatchObject({ status: 401 })
    await vi.waitFor(() => expect(sent).toHaveLength(1))
    await context.session.logout()
    context.session.signIn(await context.identity.call((c) => c.POST('/v1/auth/login', { body: { email: 'priya@shazlo.store', password: DEMO_ADMIN.password } })))
    answer()
    await call
    expect(sent).toHaveLength(1)
    expect(context.session.get().admin?.email).toBe('priya@shazlo.store')
    context.session.close()
  })

  it('renews a 401 once, shared by parallel calls', async () => {
    const { context, identityDb } = await signedIn()
    let refreshes = 0
    server.events.on('request:start', ({ request }) => {
      if (request.url.endsWith('/v1/auth/refresh')) refreshes += 1
    })
    identityDb.access.clear() // every current access token is now rejected
    const [a, b, c] = await Promise.all([0, 1, 2].map(() => context.identity.call((x) => x.GET('/v1/me'))))
    expect([a, b, c].map((m) => m?.email)).toEqual([DEMO_ADMIN.email, DEMO_ADMIN.email, DEMO_ADMIN.email])
    expect(refreshes).toBe(1)
    server.events.removeAllListeners()
    context.session.close()
  })

  it('ends the session when the refresh cookie is rejected while signed in', async () => {
    const { context, identityDb } = await signedIn()
    identityDb.refresh.clear()
    identityDb.access.clear()
    expect(await context.session.renew()).toBe(false)
    expect(context.session.get()).toMatchObject({ status: 'signed_out', reason: 'expired' })
  })

  it('a 401 whose renewal brings another admin does not send the call again with that admin’s token', async () => {
    const { context, identityDb } = await signedIn()
    // Another tab signed out and in as Priya, and this one missed it: the cookie is now hers.
    const other = createAppContext({ identityUrl: IDENTITY_URL, channel: null })
    other.session.signIn(await other.identity.call((c) => c.POST('/v1/auth/login', { body: { email: 'priya@shazlo.store', password: DEMO_ADMIN.password } })))
    const sent: Array<string | null> = []
    server.events.on('request:start', ({ request }) => {
      if (request.url.endsWith('/v1/me')) sent.push(request.headers.get('Authorization'))
    })
    // Naman's token is refused, so his call gets a 401 and the session is renewed with the cookie.
    const naman = `Bearer ${context.session.accessToken()}`
    for (const token of [...identityDb.access.keys()]) if (`Bearer ${token}` === naman) identityDb.access.delete(token)
    await expect(context.identity.call((c) => c.GET('/v1/me'))).rejects.toMatchObject({ status: 401 })
    expect(sent).toEqual([naman])
    // The tab now has Priya's session, with nothing of Naman's kept.
    expect(context.session.get().admin?.email).toBe('priya@shazlo.store')
    server.events.removeAllListeners()
    context.session.close()
    other.session.close()
  })

  it('a call whose token and cookie are both gone fails instead of hanging', async () => {
    const { context, identityDb } = await signedIn()
    identityDb.refresh.clear()
    identityDb.access.clear()
    await expect(context.identity.call((c) => c.GET('/v1/me'))).rejects.toMatchObject({ status: 401 })
    expect(context.session.get().status).toBe('signed_out')
  })

  it('retries once on 409 refresh_conflict (another tab used the cookie a moment ago)', async () => {
    const { context } = await signedIn()
    let first = true
    server.use(
      http.post('*/v1/auth/refresh', () => {
        if (!first) return undefined
        first = false
        return HttpResponse.json(envelope('refresh_conflict'), { status: 409 })
      }),
    )
    expect(await context.session.renew()).toBe(true)
    expect(context.session.get().status).toBe('signed_in')
    context.session.close()
  })

  it('keeps the session when identity-api is down behind the dev proxy (5xx) or rate-limits the refresh', async () => {
    const { context } = await signedIn()
    for (const status of [502, 429]) {
      server.use(http.post('*/v1/auth/refresh', () => HttpResponse.text('Bad gateway', { status }), { once: true }))
      expect(await context.session.renew()).toBe(false)
      expect(context.session.get().status).toBe('signed_in')
    }
    context.session.close()
  })

  it('leaves "checking" on load when identity-api cannot be reached, as unavailable rather than signed out', async () => {
    resetMocks()
    server.use(http.post('*/v1/auth/refresh', () => HttpResponse.error()))
    const fresh = createAppContext({ identityUrl: IDENTITY_URL, channel: null })
    await fresh.session.start()
    expect(fresh.session.get().status).toBe('unavailable')
    // Try again once it is back: this browser has no cookie, so it is the sign-in form.
    server.resetHandlers()
    await fresh.session.retry()
    expect(fresh.session.get().status).toBe('signed_out')
  })
})
