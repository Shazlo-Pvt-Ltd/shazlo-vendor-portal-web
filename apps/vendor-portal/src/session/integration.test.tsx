import { http, HttpResponse, delay, type RequestHandler } from 'msw'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { getApiClient } from '../api/instance'
import { handleUnauthorized, registerSessionHooks } from '../api/session'
import { createVendorSessionStore } from './vendorSession'
import { stubApi, TEST_API as BASE } from './testApi'
import { sessionBody } from './testing'

// The API answers through MSW handlers resolved in a stubbed fetch (see renderPortal.tsx), so no
// other mock server in the test run can see or answer these calls.
const server = { use: (...handlers: RequestHandler[]) => stubApi(handlers) }
afterEach(() => {
  registerSessionHooks(undefined)
})

function wire(onCleared = () => {}) {
  const store = createVendorSessionStore(onCleared)
  registerSessionHooks({ getAccessToken: store.getAccessToken, onUnauthorized: store.renew, onApiError: () => {} })
  return store
}

describe('the session against the API', () => {
  it('restores the session on load from the cookie alone', async () => {
    server.use(http.post(`${BASE}/v1/auth/refresh`, () => HttpResponse.json(sessionBody({ token: 'restored' }))))
    const store = wire()
    await store.start()
    expect(store.getSnapshot().status).toBe('signedIn')
    expect(store.getAccessToken()).toBe('restored')
    store.close()
  })

  it('ten simultaneous requests after expiry cause exactly one refresh, and each is retried with the new token', async () => {
    let refreshes = 0
    const seen: Array<string | null> = []
    server.use(
      http.post(`${BASE}/v1/auth/refresh`, async () => {
        refreshes += 1
        await delay(30)
        return HttpResponse.json(sessionBody({ token: `fresh-${refreshes}` }))
      }),
      http.get(`${BASE}/v1/vendor/me`, ({ request }) => {
        const auth = request.headers.get('Authorization')
        seen.push(auth)
        if (auth !== 'Bearer fresh-2') {
          return HttpResponse.json({ error: { code: 'unauthorized', message: 'expired' } }, { status: 401 })
        }
        return HttpResponse.json({ user: {}, vendor: {} })
      }),
    )
    const store = wire()
    await store.start() // refresh #1: token fresh-1, which the API treats as expired
    expect(refreshes).toBe(1)
    const results = await Promise.all(Array.from({ length: 10 }, () => getApiClient().GET('/v1/vendor/me')))
    expect(results).toHaveLength(10)
    expect(refreshes).toBe(2) // exactly one more
    expect(seen.filter((a) => a === 'Bearer fresh-2')).toHaveLength(10)
    store.close()
  })

  it('retries a 401 once and then reports it, so a rejected token cannot loop', async () => {
    let calls = 0
    server.use(
      http.post(`${BASE}/v1/auth/refresh`, () => HttpResponse.json(sessionBody())),
      http.get(`${BASE}/v1/vendor/me`, () => {
        calls += 1
        return HttpResponse.json({ error: { code: 'unauthorized', message: 'no' } }, { status: 401 })
      }),
    )
    const store = wire()
    await store.start()
    await expect(getApiClient().GET('/v1/vendor/me')).rejects.toMatchObject({ status: 401 })
    expect(calls).toBe(2)
    store.close()
  })

  it('a 401 on refresh ends the session and clears the caches', async () => {
    let signedInOnce = false
    const onCleared = vi.fn()
    server.use(
      http.post(`${BASE}/v1/auth/refresh`, () => {
        if (!signedInOnce) {
          signedInOnce = true
          return HttpResponse.json(sessionBody())
        }
        return HttpResponse.json({ error: { code: 'unauthorized', message: 'gone' } }, { status: 401 })
      }),
      http.get(`${BASE}/v1/vendor/me`, () =>
        HttpResponse.json({ error: { code: 'unauthorized', message: 'expired' } }, { status: 401 }),
      ),
    )
    const store = wire(onCleared)
    await store.start()
    await expect(getApiClient().GET('/v1/vendor/me')).rejects.toMatchObject({ status: 401 })
    expect(store.getSnapshot()).toMatchObject({ status: 'signedOut', expired: true })
    expect(onCleared).toHaveBeenCalled()
    store.close()
  })

  it('retries a 409 refresh_conflict and then signs in', async () => {
    let calls = 0
    server.use(
      http.post(`${BASE}/v1/auth/refresh`, () => {
        calls += 1
        if (calls === 1) {
          return HttpResponse.json({ error: { code: 'refresh_conflict', message: 'retry' } }, { status: 409 })
        }
        return HttpResponse.json(sessionBody({ token: 'after-409' }))
      }),
    )
    const store = wire()
    await store.start()
    expect(store.getAccessToken()).toBe('after-409')
    store.close()
  })

  it('a stray 401 after a sign-out whose server call failed does not sign the seller back in', async () => {
    let refreshes = 0
    server.use(
      http.post(`${BASE}/v1/auth/refresh`, () => {
        refreshes += 1
        return HttpResponse.json(sessionBody({ token: `t${refreshes}` }))
      }),
      // The network drops the sign-out, so the refresh cookie is still good on the server.
      http.post(`${BASE}/v1/auth/logout`, () => HttpResponse.error()),
      // An editor's autosave as it unmounts, after the sign-out: no token, so a 401.
      http.put(`${BASE}/v1/vendor/brand-profile`, ({ request }) =>
        request.headers.has('Authorization')
          ? HttpResponse.json({ ok: true })
          : HttpResponse.json({ error: { code: 'unauthorized', message: 'no token' } }, { status: 401 }),
      ),
    )
    const store = wire()
    await store.start()
    expect(refreshes).toBe(1)
    await store.logout()
    await expect(getApiClient().PUT('/v1/vendor/brand-profile', { body: { brand_name: 'Atelier' } as never })).rejects.toMatchObject({ status: 401 })
    expect(refreshes).toBe(1)
    expect(store.getSnapshot()).toMatchObject({ status: 'signedOut', signedOutByUser: true })
    expect(store.getAccessToken()).toBeNull()
    store.close()
  })

  it('the password change’s own 401 renewal (it skips the client’s) also needs a token: none after a sign-out', async () => {
    let refreshes = 0
    server.use(
      http.post(`${BASE}/v1/auth/refresh`, () => {
        refreshes += 1
        return HttpResponse.json(sessionBody())
      }),
      http.post(`${BASE}/v1/auth/logout`, () => HttpResponse.error()),
    )
    const store = wire()
    await store.start()
    await store.logout()
    // What useChangePassword (api/queries.ts) asks when its call is refused.
    expect(await handleUnauthorized()).toBe(false)
    expect(refreshes).toBe(1)
    expect(store.getSnapshot()).toMatchObject({ status: 'signedOut', signedOutByUser: true })
    store.close()
  })

  it('a 401 whose renewal brings another seller does not send the first seller’s request again', async () => {
    let refreshes = 0
    const saves: Array<{ auth: string | null; body: unknown }> = []
    server.use(
      // The cookie now belongs to seller Y: another tab signed out and in, and this one missed it.
      http.post(`${BASE}/v1/auth/refresh`, () => {
        refreshes += 1
        const body = sessionBody({ token: refreshes === 1 ? 'tX' : 'tY' })
        return HttpResponse.json(refreshes === 1 ? body : { ...body, user: { ...body.user, id: 'uY' }, vendor: { ...body.vendor, id: 'vY' } })
      }),
      http.put(`${BASE}/v1/vendor/brand-profile`, async ({ request }) => {
        const auth = request.headers.get('Authorization')
        saves.push({ auth, body: await request.json() })
        return auth === 'Bearer tX'
          ? HttpResponse.json({ error: { code: 'unauthorized', message: 'expired' } }, { status: 401 })
          : HttpResponse.json({ ok: true })
      }),
    )
    const onCleared = vi.fn()
    const store = wire(onCleared)
    await store.start()
    await expect(getApiClient().PUT('/v1/vendor/brand-profile', { body: { brand_name: 'Seller X brand' } as never })).rejects.toMatchObject({ status: 401 })
    // Seller X's change never reaches seller Y's account.
    expect(saves).toEqual([{ auth: 'Bearer tX', body: { brand_name: 'Seller X brand' } }])
    expect(refreshes).toBe(2)
    // This tab now shows seller Y, with nothing of X's kept.
    expect(store.getSnapshot()).toMatchObject({ status: 'signedIn', user: { id: 'uY' }, vendor: { id: 'vY' } })
    expect(store.getAccessToken()).toBe('tY')
    expect(onCleared).toHaveBeenCalledOnce()
    store.close()
  })

  it('logout posts to the server and leaves no token', async () => {
    let logouts = 0
    server.use(
      http.post(`${BASE}/v1/auth/refresh`, () => HttpResponse.json(sessionBody())),
      http.post(`${BASE}/v1/auth/logout`, () => {
        logouts += 1
        return new HttpResponse(null, { status: 204 })
      }),
    )
    const store = wire()
    await store.start()
    await store.logout()
    expect(logouts).toBe(1)
    expect(store.getAccessToken()).toBeNull()
    store.close()
  })
})
