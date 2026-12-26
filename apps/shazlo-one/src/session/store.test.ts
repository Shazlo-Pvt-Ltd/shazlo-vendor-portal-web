import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '../api/http'
import { registerSensitiveReset } from '../security/sensitiveState'
import {
  AudienceNotAllowedError,
  NotSignedInError,
  UnknownAudienceError,
  isAdminProfile,
  isSessionResponse,
  isTokenResponse,
} from './store'
import { adminProfile, apiError, fakeChannels, makeStore, sessionBody } from './testing'

const networkError = () => new ApiError(0, 'network_error', 'offline')

afterEach(() => {
  vi.useRealTimers()
})

describe('restoring the session on load', () => {
  it('signs in from the refresh cookie with the profile it answers, and writes nothing to storage', async () => {
    const setItem = vi.spyOn(Storage.prototype, 'setItem')
    const { store } = makeStore({
      refresh: async () => sessionBody({ admin: { display_name: 'From Refresh' }, roles: ['reviewer'] }),
    })
    expect(store.get().status).toBe('checking')
    await store.start()
    expect(store.get()).toMatchObject({
      status: 'signed_in',
      admin: { display_name: 'From Refresh', roles: ['reviewer'] },
    })
    expect(store.accessToken()).toBe('token-1')
    expect(setItem).not.toHaveBeenCalled()
    expect(JSON.stringify({ ...localStorage, ...sessionStorage })).not.toContain('token-1')
    store.close()
  })

  it('is signed out on a 401 and clears the caches', async () => {
    const onCleared = vi.fn()
    const { store } = makeStore({ refresh: async () => { throw apiError(401, 'unauthorized') }, onCleared })
    await store.start()
    expect(store.get()).toMatchObject({ status: 'signed_out', reason: undefined, admin: null })
    expect(onCleared).toHaveBeenCalledOnce()
    store.close()
  })

  it('is unavailable, not signed out, when the server cannot be reached; retry recovers', async () => {
    let down = true
    const { store } = makeStore({
      refresh: async () => {
        if (down) throw networkError()
        return sessionBody()
      },
    })
    await store.start()
    expect(store.get().status).toBe('unavailable')
    down = false
    await store.retry()
    expect(store.get().status).toBe('signed_in')
    store.close()
  })

  it.each([429, 500, 502, 503, 408])('is unavailable on a %i while loading, and holds no half session', async (status) => {
    const { store } = makeStore({ refresh: async () => { throw apiError(status, 'busy') } })
    await store.start()
    expect(store.get().status).toBe('unavailable')
    expect(store.accessToken()).toBeNull()
    store.close()
  })

  it.each([400, 403, 422])('is signed out on a %i: the cookie is not accepted', async (status) => {
    const { store } = makeStore({ refresh: async () => { throw apiError(status, 'refused') } })
    await store.start()
    expect(store.get().status).toBe('signed_out')
    store.close()
  })

  it('calling start twice refreshes once', async () => {
    const refresh = vi.fn(async () => sessionBody())
    const { store } = makeStore({ refresh })
    await Promise.all([store.start(), store.start()])
    expect(refresh).toHaveBeenCalledTimes(1)
    store.close()
  })

  it('does not trust an answer that is not a session', async () => {
    const { store } = makeStore({ refresh: async () => ({ access_token: 'x' }) as never })
    await store.start()
    expect(store.accessToken()).toBeNull()
    expect(store.get().status).toBe('unavailable')
    store.close()
  })
})

describe('an admin who must change their password', () => {
  it('is held at that step: the session says so, whatever the profile says', async () => {
    const { store } = makeStore({
      refresh: async () => ({ ...sessionBody({ roles: ['super_admin'] }), must_change_password: true }),
    })
    await store.start()
    expect(store.get()).toMatchObject({ status: 'signed_in', admin: { must_change_password: true } })
    expect(store.get().admin?.email).toBe('admin@shazlo.test')
    store.close()
  })

  it('gets no module tokens', async () => {
    const exchange = vi.fn()
    const { store } = makeStore({ refresh: async () => sessionBody({ must_change_password: true }), exchange })
    await store.start()
    await expect(store.getModuleToken('vendor-admin')).rejects.toBeInstanceOf(NotSignedInError)
    expect(exchange).not.toHaveBeenCalled()
    store.close()
  })

  it('becomes a normal session when sign-in returns the new token, and tells the other tabs', async () => {
    const channels = fakeChannels()
    const a = makeStore({ channel: channels(), refresh: async () => sessionBody({ must_change_password: true }) }).store
    const b = makeStore({ channel: channels(), refresh: async () => sessionBody({ must_change_password: true }) }).store
    await Promise.all([a.start(), b.start()])
    const refresh = vi.fn(async () => sessionBody({ token: 'normal' }))
    // Tab B's next refresh finds the new cookie.
    ;(b as unknown as { deps: { refresh: typeof refresh } }).deps.refresh = refresh
    a.signIn(sessionBody({ token: 'normal' }))
    expect(a.get()).toMatchObject({ status: 'signed_in', admin: { roles: ['super_admin'], must_change_password: false } })
    await vi.waitFor(() => expect(b.get().status).toBe('signed_in'))
    a.close()
    b.close()
  })
})

describe('renewal', () => {
  it('shares one refresh between concurrent callers', async () => {
    let calls = 0
    const { store } = makeStore({
      refresh: async () => {
        calls += 1
        await new Promise((resolve) => setTimeout(resolve, 20))
        return sessionBody({ token: `t${calls}` })
      },
    })
    await store.start()
    calls = 0
    const results = await Promise.all(Array.from({ length: 10 }, () => store.renew()))
    expect(results.every(Boolean)).toBe(true)
    expect(calls).toBe(1)
    store.close()
  })

  it('waits and retries once on 409 refresh_conflict', async () => {
    let calls = 0
    const { store } = makeStore({
      refresh: async () => {
        calls += 1
        if (calls === 1) throw apiError(409, 'refresh_conflict')
        return sessionBody({ token: 'after-conflict' })
      },
    })
    await store.start()
    expect(calls).toBe(2)
    expect(store.accessToken()).toBe('after-conflict')
    store.close()
  })

  it('gives up after a second 409, without signing out', async () => {
    const { store } = makeStore({ refresh: async () => { throw apiError(409, 'refresh_conflict') } })
    await store.start()
    expect(store.get().status).toBe('unavailable')
    store.close()
  })

  it('renews at 80% of the token life, not before', async () => {
    vi.useFakeTimers()
    let calls = 0
    const { store } = makeStore({
      refresh: async () => {
        calls += 1
        return sessionBody({ token: `t${calls}`, expires_in: 900 })
      },
    })
    await store.start()
    expect(calls).toBe(1)
    await vi.advanceTimersByTimeAsync(719_000)
    expect(calls).toBe(1)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(calls).toBe(2)
    expect(store.accessToken()).toBe('t2')
    store.close()
  })

  it('ends the session, flagged expired, when renewal gets a 401 mid-work, and runs the clean-up', async () => {
    let answer: 'ok' | 'denied' = 'ok'
    const reset = vi.fn()
    const undo = registerSensitiveReset(reset)
    const onCleared = vi.fn()
    const { store } = makeStore({
      refresh: async () => {
        if (answer === 'denied') throw apiError(401, 'unauthorized')
        return sessionBody()
      },
      onCleared,
    })
    await store.start()
    answer = 'denied'
    expect(await store.renew()).toBe(false)
    expect(store.get()).toMatchObject({ status: 'signed_out', reason: 'expired', admin: null })
    expect(store.accessToken()).toBeNull()
    expect(reset).toHaveBeenCalledOnce()
    expect(onCleared).toHaveBeenCalledOnce()
    undo()
    store.close()
  })

  it('keeps the session when renewal fails for a network reason, and tries again in 15 seconds', async () => {
    vi.useFakeTimers()
    let down = false
    let calls = 0
    const { store } = makeStore({
      refresh: async () => {
        calls += 1
        if (down) throw networkError()
        return sessionBody({ token: `t${calls}` })
      },
    })
    await store.start()
    down = true
    expect(await store.renew()).toBe(false)
    expect(store.get().status).toBe('signed_in')
    expect(calls).toBe(2)
    down = false
    await vi.advanceTimersByTimeAsync(14_000)
    expect(calls).toBe(2)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(calls).toBe(3)
    expect(store.accessToken()).toBe('t3')
    store.close()
  })

  it('treats a server error (5xx) while signed in like the network: the session stays', async () => {
    let failing = false
    const onCleared = vi.fn()
    const { store } = makeStore({
      refresh: async () => {
        if (failing) throw apiError(503, 'unavailable')
        return sessionBody({ token: 'kept' })
      },
      onCleared,
    })
    await store.start()
    failing = true
    expect(await store.renew()).toBe(false)
    expect(store.get().status).toBe('signed_in')
    expect(store.accessToken()).toBe('kept')
    expect(onCleared).not.toHaveBeenCalled()
    store.close()
  })

  it('ends the session on a failure it does not understand, rather than keep a half session', async () => {
    let broken = false
    const { store } = makeStore({
      refresh: async () => {
        if (broken) throw new TypeError('not a session')
        return sessionBody()
      },
    })
    await store.start()
    broken = true
    expect(await store.renew()).toBe(false)
    expect(store.get()).toMatchObject({ status: 'signed_out', reason: 'expired' })
    store.close()
  })

  it('ignores a refresh that answers after the store was closed', async () => {
    let answer: (value: ReturnType<typeof sessionBody>) => void = () => {}
    const { store } = makeStore({ refresh: () => new Promise((resolve) => { answer = resolve }) })
    const started = store.start()
    store.close()
    answer(sessionBody({ token: 'too-late' }))
    await started
    expect(store.accessToken()).toBeNull()
    expect(store.get().status).toBe('checking')
  })

  it('stops renewing after logout', async () => {
    vi.useFakeTimers()
    const refresh = vi.fn(async () => sessionBody({ expires_in: 60 }))
    const { store } = makeStore({ refresh })
    await store.start()
    await store.logout()
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(refresh).toHaveBeenCalledOnce()
    store.close()
  })

  it('never schedules a renewal sooner than a second, whatever expires_in says', async () => {
    vi.useFakeTimers()
    const refresh = vi.fn(async () => sessionBody({ expires_in: 1 }))
    const { store } = makeStore({ refresh })
    await store.start()
    await vi.advanceTimersByTimeAsync(999)
    expect(refresh).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(2)
    expect(refresh).toHaveBeenCalledTimes(2)
    store.close()
  })
})

describe('signing out', () => {
  it('calls the server, ends the session, clears caches and sensitive forms, and is flagged as the admin’s choice', async () => {
    const logout = vi.fn(async () => {})
    const onCleared = vi.fn()
    const reset = vi.fn()
    const undo = registerSensitiveReset(reset)
    const { store } = makeStore({ logout, onCleared })
    await store.start()
    await store.logout()
    expect(logout).toHaveBeenCalledOnce()
    expect(store.get()).toMatchObject({ status: 'signed_out', reason: 'signed_out' })
    expect(store.accessToken()).toBeNull()
    expect(reset).toHaveBeenCalledOnce()
    expect(onCleared).toHaveBeenCalledOnce()
    undo()
    store.close()
  })

  it('ends the session even when the server cannot be told', async () => {
    const { store } = makeStore({ logout: async () => { throw networkError() } })
    await store.start()
    await store.logout()
    expect(store.get().status).toBe('signed_out')
    store.close()
  })
})

/** Lets a renewal send its request: it takes its turn first. */
const sent = async () => {
  for (let i = 0; i < 10; i += 1) await Promise.resolve()
}

describe('a sign-out while a renewal is under way', () => {
  type Body = ReturnType<typeof sessionBody>

  it('is not undone when the refresh answers afterwards', async () => {
    let answer: (value: Body) => void = () => {}
    let calls = 0
    const refresh = () => {
      calls += 1
      if (calls === 1) return Promise.resolve(sessionBody({ token: 't1' }))
      return new Promise<Body>((resolve) => {
        answer = resolve
      })
    }
    const { store } = makeStore({ refresh })
    await store.start()
    const renewing = store.renew()
    await sent()
    await store.logout()
    answer(sessionBody({ token: 'too-late' }))
    expect(await renewing).toBe(false)
    expect(store.get()).toMatchObject({ status: 'signed_out', reason: 'signed_out' })
    expect(store.accessToken()).toBeNull()
    store.close()
  })

  it('is not undone when the retry after a 409 answers afterwards', async () => {
    let answer: (value: Body) => void = () => {}
    let calls = 0
    const refresh = () => {
      calls += 1
      if (calls === 1) return Promise.resolve(sessionBody())
      if (calls === 2) return Promise.reject(apiError(409, 'refresh_conflict'))
      return new Promise<Body>((resolve) => {
        answer = resolve
      })
    }
    const { store } = makeStore({ refresh })
    await store.start()
    const renewing = store.renew()
    await vi.waitFor(() => expect(calls).toBe(3))
    await store.logout()
    answer(sessionBody({ token: 'too-late' }))
    expect(await renewing).toBe(false)
    expect(store.get().status).toBe('signed_out')
    expect(store.accessToken()).toBeNull()
    store.close()
  })

  it('from another tab wins over this tab’s renewal', async () => {
    const channels = fakeChannels()
    let answer: (value: Body) => void = () => {}
    let calls = 0
    const refresh = () => {
      calls += 1
      if (calls === 1) return Promise.resolve(sessionBody())
      return new Promise<Body>((resolve) => {
        answer = resolve
      })
    }
    const a = makeStore({ channel: channels() }).store
    const b = makeStore({ channel: channels(), refresh }).store
    await Promise.all([a.start(), b.start()])
    const renewing = b.renew()
    await sent()
    await a.logout()
    answer(sessionBody({ token: 'too-late' }))
    await renewing
    expect(b.get().status).toBe('signed_out')
    expect(b.accessToken()).toBeNull()
    a.close()
    b.close()
  })

  it('keeps the admin’s choice when the refresh then fails with a 401', async () => {
    let fail: (error: unknown) => void = () => {}
    let calls = 0
    const refresh = () => {
      calls += 1
      if (calls === 1) return Promise.resolve(sessionBody())
      return new Promise<Body>((_resolve, reject) => {
        fail = reject
      })
    }
    const { store } = makeStore({ refresh })
    await store.start()
    const renewing = store.renew()
    await sent()
    await store.logout()
    fail(apiError(401, 'invalid_refresh_token'))
    await renewing
    expect(store.get()).toMatchObject({ status: 'signed_out', reason: 'signed_out' })
    store.close()
  })

  it('still restores this tab when another tab signs in again before the old renewal answers', async () => {
    const channels = fakeChannels()
    let answer: (value: Body) => void = () => {}
    let calls = 0
    const refresh = () => {
      calls += 1
      if (calls === 2) {
        return new Promise<Body>((resolve) => {
          answer = resolve
        })
      }
      return Promise.resolve(sessionBody({ token: `t${calls}` }))
    }
    const a = makeStore({ channel: channels() }).store
    const b = makeStore({ channel: channels(), refresh }).store
    await Promise.all([a.start(), b.start()])
    const renewing = b.renew()
    await sent()
    await a.logout()
    a.signIn(sessionBody({ token: 'a-again' }))
    // The new refresh waits for the old one, so the two never race for the cookie.
    expect(calls).toBe(2)
    answer(sessionBody({ token: 'stale' }))
    expect(await renewing).toBe(false)
    await vi.waitFor(() => expect(b.get().status).toBe('signed_in'))
    expect(b.accessToken()).toBe('t3')
    a.close()
    b.close()
  })

  it('stays signed out when the other tab signs in and out again while the old renewal is still on its way', async () => {
    const channels = fakeChannels()
    let answer: (value: Body) => void = () => {}
    let calls = 0
    // The other tab's last sign-out could not reach identity-api, so the cookie still works.
    const refresh = vi.fn(() => {
      calls += 1
      if (calls === 2) {
        return new Promise<Body>((resolve) => {
          answer = resolve
        })
      }
      return Promise.resolve(sessionBody({ token: `t${calls}` }))
    })
    const a = makeStore({ channel: channels(), logout: async () => { throw networkError() } }).store
    const b = makeStore({ channel: channels(), refresh }).store
    await Promise.all([a.start(), b.start()])
    const renewing = b.renew()
    await sent()
    await a.logout()
    a.signIn(sessionBody({ token: 'a-again' }))
    await a.logout()
    answer(sessionBody({ token: 'stale' }))
    expect(await renewing).toBe(false)
    // Whatever was queued for the sign-in in between belongs to a session that has ended too.
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(b.get()).toMatchObject({ status: 'signed_out', reason: 'signed_out' })
    expect(b.accessToken()).toBeNull()
    expect(refresh).toHaveBeenCalledTimes(2)
    a.close()
    b.close()
  })

  it('ends in whatever the admin did last, however sign-ins, sign-outs and renewals interleave', async () => {
    const channels = fakeChannels()
    const answers: Array<() => void> = []
    let n = 0
    // Every refresh waits until the test answers it, so the answers can come in any order.
    const refresh = () =>
      new Promise<Body>((resolve) => {
        const token = `r${(n += 1)}`
        answers.push(() => resolve(sessionBody({ token })))
      })
    const a = makeStore({ channel: channels(), logout: async () => { throw networkError() } }).store
    const b = makeStore({ channel: channels(), refresh }).store
    a.signIn(sessionBody({ token: 'a1' }))
    b.signIn(sessionBody({ token: 'b1' }))
    for (let round = 0; round < 5; round += 1) {
      void b.renew()
      await a.logout()
      a.signIn(sessionBody({ token: `a${round + 2}` }))
      void b.renew()
    }
    await a.logout()
    // Answer everything, newest first, then oldest first for whatever that queued.
    while (answers.length > 0) {
      answers.splice(0).reverse().forEach((go) => go())
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    expect(b.get()).toMatchObject({ status: 'signed_out', reason: 'signed_out' })
    expect(b.accessToken()).toBeNull()
    a.close()
    b.close()
  })

  describe('a sign-in here while a renewal another tab’s sign-in started is under way', () => {
    async function renewalFromAnotherTab() {
      const channels = fakeChannels()
      const pending = { answer: (_value: Body) => {}, fail: (_error: unknown) => {} }
      let n = 0
      const a = makeStore({
        channel: channels(),
        refresh: () => {
          n += 1
          if (n === 1) return Promise.reject(apiError(401, 'invalid_refresh_token'))
          return new Promise<Body>((resolve, reject) => {
            pending.answer = resolve
            pending.fail = reject
          })
        },
      }).store
      const b = makeStore({ channel: channels() }).store
      await a.start()
      b.signIn(sessionBody({ token: 'tB' }))
      a.signIn(sessionBody({ token: 'tA', admin: { id: 'aA', email: 'a@shazlo.test' } }))
      return { a, b, pending }
    }

    it('is not signed out when that renewal is refused', async () => {
      const { a, b, pending } = await renewalFromAnotherTab()
      pending.fail(apiError(401, 'invalid_refresh_token'))
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(a.get()).toMatchObject({ status: 'signed_in', admin: { id: 'aA' } })
      expect(a.accessToken()).toBe('tA')
      a.close()
      b.close()
    })

    it('keeps its own session when that renewal brings another', async () => {
      const { a, b, pending } = await renewalFromAnotherTab()
      pending.answer(sessionBody({ token: 'tB-cookie' }))
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(a.get()).toMatchObject({ status: 'signed_in', admin: { id: 'aA' } })
      expect(a.accessToken()).toBe('tA')
      a.close()
      b.close()
    })
  })

  it('a stray 401 after the admin signed out does not turn it into an expiry', async () => {
    let signedOut = false
    const refresh = async () => {
      if (signedOut) throw apiError(401, 'invalid_refresh_token')
      return sessionBody()
    }
    const onCleared = vi.fn()
    const { store } = makeStore({ refresh, onCleared })
    await store.start()
    await store.logout()
    signedOut = true
    expect(await store.renew()).toBe(false)
    expect(store.get()).toMatchObject({ status: 'signed_out', reason: 'signed_out' })
    expect(onCleared).toHaveBeenCalledOnce()
    store.close()
  })
})

describe('tabs', () => {
  it('signing out in one tab signs out every tab, and no token travels', async () => {
    const channels = fakeChannels()
    const sent: unknown[] = []
    const first = channels()
    const original = first.postMessage
    first.postMessage = (data) => {
      sent.push(data)
      original(data)
    }
    const onClearedB = vi.fn()
    const a = makeStore({ channel: first }).store
    const b = makeStore({ channel: channels(), onCleared: onClearedB }).store
    await Promise.all([a.start(), b.start()])
    await a.logout()
    expect(b.get()).toMatchObject({ status: 'signed_out', reason: 'signed_out' })
    expect(b.accessToken()).toBeNull()
    expect(onClearedB).toHaveBeenCalledOnce()
    expect(sent).toEqual([{ type: 'logout' }])
    expect(JSON.stringify(sent)).not.toContain('token')
    a.close()
    b.close()
  })

  it('signing in in one tab restores the session in a signed-out tab, sending only the word login', async () => {
    const channels = fakeChannels()
    const sent: unknown[] = []
    const first = channels()
    const original = first.postMessage
    first.postMessage = (data) => {
      sent.push(data)
      original(data)
    }
    let cookie = false
    const a = makeStore({ channel: first, refresh: async () => { throw apiError(401, 'unauthorized') } }).store
    const b = makeStore({
      channel: channels(),
      refresh: async () => {
        if (!cookie) throw apiError(401, 'unauthorized')
        return sessionBody({ token: 'b-token' })
      },
    }).store
    await Promise.all([a.start(), b.start()])
    cookie = true
    a.signIn(sessionBody())
    expect(sent).toEqual([{ type: 'login' }])
    await vi.waitFor(() => expect(b.get().status).toBe('signed_in'))
    expect(b.accessToken()).toBe('b-token')
    a.close()
    b.close()
  })

  it('ignores anything but the two words, and a login while already signed in', async () => {
    const channel = { onmessage: null as ((event: MessageEvent) => void) | null, postMessage: () => {}, close: () => {} }
    const refresh = vi.fn(async () => sessionBody())
    const onCleared = vi.fn()
    const { store } = makeStore({ channel, refresh, onCleared })
    await store.start()
    for (const data of [null, 'logout', { type: 'LOGOUT' }, { kind: 'logout' }, 42, { type: 'login', token: 'x' }]) {
      channel.onmessage?.({ data } as MessageEvent)
    }
    await Promise.resolve()
    expect(store.get().status).toBe('signed_in')
    expect(refresh).toHaveBeenCalledOnce()
    expect(onCleared).not.toHaveBeenCalled()
    store.close()
  })

  it('stops listening once closed', async () => {
    const channel = { onmessage: null as ((event: MessageEvent) => void) | null, postMessage: () => {}, close: vi.fn() }
    const { store } = makeStore({ channel })
    await store.start()
    store.close()
    expect(channel.onmessage).toBeNull()
    expect(channel.close).toHaveBeenCalledOnce()
  })
})

describe('module tokens', () => {
  it('exchanges once per module and reuses the token while it lasts', async () => {
    const exchange = vi.fn(async (audience: string) => ({
      access_token: `m-${audience}`,
      token_type: 'Bearer',
      expires_in: 300,
      audience,
    }))
    const { store } = makeStore({ exchange })
    await store.start()
    const [one, two] = await Promise.all([store.getModuleToken('vendor-admin'), store.getModuleToken('vendor-admin')])
    expect(one).toBe(two)
    expect(one.accessToken).toBe('m-vendor-admin')
    await store.getModuleToken('vendor-admin')
    expect(exchange).toHaveBeenCalledOnce()
    expect(exchange).toHaveBeenCalledWith('vendor-admin', 'token-1')
    await store.getModuleToken('other')
    expect(exchange).toHaveBeenCalledTimes(2)
    store.close()
  })

  it('exchanges again once the module token is near its end', async () => {
    vi.useFakeTimers()
    const exchange = vi.fn(async (audience: string) => ({
      access_token: `m${exchange.mock.calls.length}`,
      token_type: 'Bearer',
      expires_in: 300,
      audience,
    }))
    const { store } = makeStore({ exchange, refresh: async () => sessionBody({ expires_in: 3600 }) })
    await store.start()
    expect((await store.getModuleToken('m')).accessToken).toBe('m1')
    await vi.advanceTimersByTimeAsync(295_000)
    expect((await store.getModuleToken('m')).accessToken).toBe('m2')
    store.close()
  })

  it('never keeps a module token past the identity token’s own expiry', async () => {
    vi.useFakeTimers()
    const { store } = makeStore({
      refresh: async () => sessionBody({ expires_in: 60 }),
      exchange: async (audience) => ({ access_token: 'm', token_type: 'Bearer', expires_in: 300, audience }),
    })
    await store.start()
    const issuedAt = Date.now()
    const token = await store.getModuleToken('m')
    expect(token.expiresAt).toBe(issuedAt + 60_000)
    store.close()
  })

  it('renews the identity token first when it is about to end', async () => {
    vi.useFakeTimers()
    const refresh = vi.fn(async () => sessionBody({ token: `t${refresh.mock.calls.length}`, expires_in: 900 }))
    const exchange = vi.fn(async (audience: string, token: string) => ({
      access_token: `m-for-${token}`,
      token_type: 'Bearer',
      expires_in: 300,
      audience,
    }))
    // Renewal is off here so only the exchange can trigger one.
    const { store } = makeStore({ refresh, exchange, renewAt: 100 })
    await store.start()
    await vi.advanceTimersByTimeAsync(895_000)
    const token = await store.getModuleToken('m')
    expect(refresh).toHaveBeenCalledTimes(2)
    expect(token.accessToken).toBe('m-for-t2')
    store.close()
  })

  it('renews once and tries again when identity-api refuses the identity token', async () => {
    let first = true
    const exchange = vi.fn(async (audience: string, token: string) => {
      if (first) {
        first = false
        throw apiError(401, 'unauthorized')
      }
      return { access_token: `m-for-${token}`, token_type: 'Bearer', expires_in: 300, audience }
    })
    let n = 0
    const { store } = makeStore({ exchange, refresh: async () => sessionBody({ token: `t${(n += 1)}` }) })
    await store.start()
    const token = await store.getModuleToken('m')
    expect(token.accessToken).toBe('m-for-t2')
    expect(exchange).toHaveBeenCalledTimes(2)
    store.close()
  })

  it('surfaces 403 audience_not_allowed and 400 unknown_audience as typed errors, and does not cache them', async () => {
    const exchange = vi.fn(async (audience: string) => {
      if (audience === 'forbidden') throw apiError(403, 'audience_not_allowed')
      throw apiError(400, 'unknown_audience')
    })
    const { store } = makeStore({ exchange })
    await store.start()
    await expect(store.getModuleToken('forbidden')).rejects.toMatchObject({
      name: 'AudienceNotAllowedError',
      audience: 'forbidden',
    })
    await expect(store.getModuleToken('forbidden')).rejects.toBeInstanceOf(AudienceNotAllowedError)
    await expect(store.getModuleToken('nope')).rejects.toBeInstanceOf(UnknownAudienceError)
    expect(exchange).toHaveBeenCalledTimes(3)
    store.close()
  })

  it('passes other failures through untouched', async () => {
    const { store } = makeStore({ exchange: async () => { throw networkError() } })
    await store.start()
    await expect(store.getModuleToken('m')).rejects.toMatchObject({ status: 0 })
    store.close()
  })

  it('forgets every module token when the session ends, and hands out none to the next admin', async () => {
    const exchange = vi.fn(async (audience: string, token: string) => ({
      access_token: `m-for-${token}`,
      token_type: 'Bearer',
      expires_in: 300,
      audience,
    }))
    let n = 0
    const { store } = makeStore({ exchange, refresh: async () => sessionBody({ token: `t${(n += 1)}` }) })
    await store.start()
    await store.getModuleToken('m')
    await store.logout()
    await expect(store.getModuleToken('m')).rejects.toBeInstanceOf(NotSignedInError)
    store.signIn(sessionBody({ token: 'next-admin' }))
    expect((await store.getModuleToken('m')).accessToken).toBe('m-for-next-admin')
    store.close()
  })

  it('drops the previous admin’s caches and module tokens when a renewal brings another admin', async () => {
    const onCleared = vi.fn()
    const reset = vi.fn()
    const undo = registerSensitiveReset(reset)
    let n = 0
    const exchange = vi.fn(async (audience: string, token: string) => ({
      access_token: `m-for-${token}`,
      token_type: 'Bearer',
      expires_in: 300,
      audience,
    }))
    const { store } = makeStore({
      onCleared,
      exchange,
      refresh: async () => sessionBody({ token: `t${(n += 1)}`, admin: n === 1 ? { id: 'a1' } : { id: 'b2', email: 'b@shazlo.test' } }),
    })
    await store.start()
    expect((await store.getModuleToken('m')).accessToken).toBe('m-for-t1')
    // The new admin's session is taken, but the renewal says no: a call made for the previous admin
    // must not be sent again with this token.
    expect(await store.renew()).toBe(false)
    expect(store.get().admin?.id).toBe('b2')
    expect(onCleared).toHaveBeenCalledOnce()
    expect(reset).toHaveBeenCalledOnce()
    expect((await store.getModuleToken('m')).accessToken).toBe('m-for-t2')
    undo()
    store.close()
  })

  it('keeps the caches when a renewal brings the same admin', async () => {
    const onCleared = vi.fn()
    const exchange = vi.fn(async (audience: string) => ({ access_token: 'm', token_type: 'Bearer', expires_in: 300, audience }))
    const { store } = makeStore({ onCleared, exchange })
    await store.start()
    await store.getModuleToken('m')
    expect(await store.renew()).toBe(true)
    await store.getModuleToken('m')
    expect(onCleared).not.toHaveBeenCalled()
    expect(exchange).toHaveBeenCalledOnce()
    store.close()
  })

  it('exchanges again, and drops the caches, when a renewal changes the admin’s roles', async () => {
    let n = 0
    const onCleared = vi.fn()
    const exchange = vi.fn(async (audience: string) => ({ access_token: 'm', token_type: 'Bearer', expires_in: 300, audience }))
    const { store } = makeStore({
      exchange,
      onCleared,
      refresh: async () => sessionBody({ roles: (n += 1) === 1 ? ['super_admin'] : ['vendor_reviewer'] }),
    })
    await store.start()
    await store.getModuleToken('m')
    // Other roles count as someone else: a call made under the old ones is not sent again.
    expect(await store.renew()).toBe(false)
    expect(store.get().admin?.roles).toEqual(['vendor_reviewer'])
    expect(onCleared).toHaveBeenCalledOnce()
    await store.getModuleToken('m')
    expect(exchange).toHaveBeenCalledTimes(2)
    store.close()
  })

  it('hands out no cached module token once a renewal says the password must change', async () => {
    let n = 0
    const { store } = makeStore({ refresh: async () => sessionBody({ must_change_password: (n += 1) > 1 }) })
    await store.start()
    await store.getModuleToken('m')
    await store.renew()
    expect(store.get()).toMatchObject({ status: 'signed_in', admin: { must_change_password: true } })
    await expect(store.getModuleToken('m')).rejects.toBeInstanceOf(NotSignedInError)
    store.close()
  })

  it('an exchange from an ended session does not stop the next session’s callers sharing theirs', async () => {
    const releases: Array<() => void> = []
    const exchange = vi.fn(
      (audience: string, token: string) =>
        new Promise<{ access_token: string; token_type: string; expires_in: number; audience: string }>((resolve) => {
          releases.push(() => resolve({ access_token: `m-${token}`, token_type: 'Bearer', expires_in: 300, audience }))
        }),
    )
    const { store } = makeStore({ exchange })
    await store.start()
    const old = store.getModuleToken('m').catch((error: unknown) => error)
    await vi.waitFor(() => expect(exchange).toHaveBeenCalledTimes(1))
    await store.logout()
    store.signIn(sessionBody({ token: 'next' }))
    const first = store.getModuleToken('m')
    await vi.waitFor(() => expect(exchange).toHaveBeenCalledTimes(2))
    releases[0]?.()
    expect(await old).toBeInstanceOf(NotSignedInError)
    const second = store.getModuleToken('m')
    // Before the fix the old exchange's clean-up removed the new one, so this started a third.
    for (const release of releases.slice(1)) release()
    await Promise.all([first, second])
    expect(exchange).toHaveBeenCalledTimes(2)
    store.close()
  })

  it('drops a token whose exchange finishes after the session ended', async () => {
    let release: () => void = () => {}
    const exchange = vi.fn(
      (audience: string) =>
        new Promise<{ access_token: string; token_type: string; expires_in: number; audience: string }>((resolve) => {
          release = () => resolve({ access_token: 'late', token_type: 'Bearer', expires_in: 300, audience })
        }),
    )
    const { store } = makeStore({ exchange })
    await store.start()
    const pending = store.getModuleToken('m')
    await vi.waitFor(() => expect(exchange).toHaveBeenCalled())
    await store.logout()
    release()
    await expect(pending).rejects.toBeInstanceOf(NotSignedInError)
    store.close()
  })
})

describe('isSessionResponse and isAdminProfile', () => {
  it.each([
    ['null', null],
    ['a string', 'token'],
    ['no admin', { access_token: 'a', expires_in: 1, must_change_password: false }],
    ['no flag', { access_token: 'a', expires_in: 1, admin: adminProfile() }],
    ['a numeric token', { ...sessionBody(), access_token: 1 }],
    ['roles that are not strings', { ...sessionBody(), admin: { ...adminProfile(), roles: [1] } }],
    ['an empty token', { ...sessionBody(), access_token: '' }],
    ['a zero lifetime', { ...sessionBody(), expires_in: 0 }],
    ['a negative lifetime', { ...sessionBody(), expires_in: -5 }],
    ['a lifetime setTimeout cannot hold', { ...sessionBody(), expires_in: 1e12 }],
  ])('rejects %s', (_name, value) => {
    expect(isSessionResponse(value)).toBe(false)
  })

  it('checks the token exchange answer the same way', () => {
    const good = { access_token: 'm', token_type: 'Bearer', expires_in: 300, audience: 'vendor-api' }
    expect(isTokenResponse(good)).toBe(true)
    expect(isTokenResponse({ ...good, access_token: '' })).toBe(false)
    expect(isTokenResponse({ ...good, expires_in: undefined })).toBe(false)
    expect(isTokenResponse(null)).toBe(false)
  })

  it('accepts a real session and profile', () => {
    expect(isSessionResponse(sessionBody())).toBe(true)
    expect(isAdminProfile(adminProfile())).toBe(true)
    expect(isAdminProfile({ ...adminProfile(), email: 3 })).toBe(false)
  })
})

describe('module tokens per module', () => {
  const tokenFor = (counter: { n: number }) =>
    vi.fn(async (audience: string) => {
      counter.n += 1
      return { access_token: `t${counter.n}`, token_type: 'Bearer', expires_in: 300, audience }
    })

  it('keeps a token for each module, even when two share an audience, and reuses a module’s own', async () => {
    const counter = { n: 0 }
    const exchange = tokenFor(counter)
    const { store } = makeStore({ exchange })
    await store.start()
    const a = await store.getModuleToken('vendor-api', 'module-a')
    const b = await store.getModuleToken('vendor-api', 'module-b')
    expect(a.accessToken).not.toBe(b.accessToken)
    expect(await store.getModuleToken('vendor-api', 'module-a')).toBe(a)
    expect(await store.getModuleToken('vendor-api', 'module-b')).toBe(b)
    expect(exchange).toHaveBeenCalledTimes(2)
    store.close()
  })

  it('defaults the scope to the audience, as before', async () => {
    const counter = { n: 0 }
    const exchange = tokenFor(counter)
    const { store } = makeStore({ exchange })
    await store.start()
    expect(await store.getModuleToken('vendor-api')).toBe(await store.getModuleToken('vendor-api'))
    expect(exchange).toHaveBeenCalledOnce()
    store.close()
  })

  it('drops one module’s tokens and leaves another module’s alone', async () => {
    const counter = { n: 0 }
    const exchange = tokenFor(counter)
    const { store } = makeStore({ exchange })
    await store.start()
    const a = await store.getModuleToken('vendor-api', 'module-a')
    const b = await store.getModuleToken('vendor-api', 'module-b')
    store.dropModuleTokens('module-a')
    expect(await store.getModuleToken('vendor-api', 'module-b')).toBe(b)
    const again = await store.getModuleToken('vendor-api', 'module-a')
    expect(again.accessToken).not.toBe(a.accessToken)
    expect(exchange).toHaveBeenCalledTimes(3)
    store.close()
  })

  it('does not drop a scope that merely starts with another’s name', async () => {
    const counter = { n: 0 }
    const { store } = makeStore({ exchange: tokenFor(counter) })
    await store.start()
    const long = await store.getModuleToken('vendor-api', 'vendor-admin')
    store.dropModuleTokens('vendor')
    expect(await store.getModuleToken('vendor-api', 'vendor-admin')).toBe(long)
    store.close()
  })

  it('hands a token still being exchanged to the caller that asked, but does not keep it after a drop', async () => {
    let release: () => void = () => {}
    let calls = 0
    const exchange = vi.fn(
      (audience: string) =>
        new Promise<{ access_token: string; token_type: string; expires_in: number; audience: string }>((resolve) => {
          calls += 1
          const token = `late-${calls}`
          release = () => resolve({ access_token: token, token_type: 'Bearer', expires_in: 300, audience })
        }),
    )
    const { store } = makeStore({ exchange })
    await store.start()
    const pending = store.getModuleToken('vendor-api', 'module-a')
    await vi.waitFor(() => expect(exchange).toHaveBeenCalledOnce())
    store.dropModuleTokens('module-a')
    release()
    expect((await pending).accessToken).toBe('late-1')
    // Nothing was kept: the next call exchanges again.
    const next = store.getModuleToken('vendor-api', 'module-a')
    await vi.waitFor(() => expect(exchange).toHaveBeenCalledTimes(2))
    release()
    expect((await next).accessToken).toBe('late-2')
    store.close()
  })

  it('forgets every module’s tokens when the session ends, whatever their scope', async () => {
    const counter = { n: 0 }
    const exchange = tokenFor(counter)
    const { store } = makeStore({ exchange })
    await store.start()
    await store.getModuleToken('vendor-api', 'module-a')
    await store.logout()
    store.signIn(sessionBody({ token: 'next-admin' }))
    const next = await store.getModuleToken('vendor-api', 'module-a')
    expect(next.accessToken).toBe('t2')
    store.close()
  })
})

describe('what the host needs to keep module tokens fresh', () => {
  const exchangeOf = () => {
    const calls: Array<{ audience: string; identityToken: string }> = []
    const exchange = vi.fn(async (audience: string, identityToken: string) => {
      calls.push({ audience, identityToken })
      return { access_token: `m${calls.length}`, token_type: 'Bearer', expires_in: 300, audience }
    })
    return { exchange, calls }
  }
  /** An identity refresh that gives each token its own name and the lifetime asked for. */
  const refreshOf = (expiresIn: number, fails?: (call: number) => unknown) => {
    let calls = 0
    const refresh = vi.fn(async () => {
      calls += 1
      const failure = fails?.(calls)
      if (failure) throw failure
      return sessionBody({ token: `id-${calls}`, expires_in: expiresIn })
    })
    return refresh
  }

  afterEach(() => {
    vi.useRealTimers()
  })

  it('records when a module token was issued, with its end never past the identity token’s', async () => {
    vi.useFakeTimers()
    const { exchange } = exchangeOf()
    const { store } = makeStore({ exchange, refresh: refreshOf(200) })
    await store.start()
    const issuedAt = Date.now()
    const token = await store.getModuleToken('vendor-api', 'm')
    expect(token.issuedAt).toBe(issuedAt)
    // The identity token has 200 seconds; the module token would have 300.
    expect(token.expiresAt).toBe(issuedAt + 200_000)
    store.close()
  })

  it('with fresh, asks for a new token while a good one is kept, and keeps the new one', async () => {
    const { exchange } = exchangeOf()
    const { store } = makeStore({ exchange })
    await store.start()
    const first = await store.getModuleToken('vendor-api', 'm')
    expect(await store.getModuleToken('vendor-api', 'm')).toBe(first)
    const second = await store.getModuleToken('vendor-api', 'm', { fresh: true })
    expect(second.accessToken).not.toBe(first.accessToken)
    expect(exchange).toHaveBeenCalledTimes(2)
    expect(await store.getModuleToken('vendor-api', 'm')).toBe(second)
    expect(exchange).toHaveBeenCalledTimes(2)
    store.close()
  })

  it('renews the identity token first when it would end before a new module token should', async () => {
    vi.useFakeTimers()
    const { exchange, calls } = exchangeOf()
    const refresh = refreshOf(400)
    const { store } = makeStore({ exchange, refresh })
    await store.start()
    await vi.advanceTimersByTimeAsync(101_000) // 299 s left on a 400 s identity token, under the 300 s a module token needs
    await store.getModuleToken('vendor-api', 'm')
    expect(refresh).toHaveBeenCalledTimes(2)
    expect(calls[0]!.identityToken).toBe('id-2')
    store.close()
  })

  it('does not renew first when the identity token has plenty of life left', async () => {
    vi.useFakeTimers()
    const { exchange } = exchangeOf()
    const refresh = refreshOf(900)
    const { store } = makeStore({ exchange, refresh })
    await store.start()
    await vi.advanceTimersByTimeAsync(100_000)
    await store.getModuleToken('vendor-api', 'm')
    expect(refresh).toHaveBeenCalledTimes(1)
    store.close()
  })

  it('does not renew first when renewing could not help: the identity token is shorter than a module token anyway', async () => {
    vi.useFakeTimers()
    const { exchange } = exchangeOf()
    const refresh = refreshOf(200)
    const { store } = makeStore({ exchange, refresh })
    await store.start()
    await vi.advanceTimersByTimeAsync(50_000)
    await store.getModuleToken('vendor-api', 'm')
    expect(refresh).toHaveBeenCalledTimes(1)
    store.close()
  })

  it('goes ahead with the identity token it has when that renewal cannot be done now', async () => {
    vi.useFakeTimers()
    const { exchange, calls } = exchangeOf()
    const refresh = refreshOf(400, (call) => (call >= 2 ? networkError() : undefined))
    const { store } = makeStore({ exchange, refresh })
    await store.start()
    await vi.advanceTimersByTimeAsync(150_000)
    const token = await store.getModuleToken('vendor-api', 'm')
    expect(calls[0]!.identityToken).toBe('id-1')
    // Cut short at the identity token's end (250 s from now), not 300.
    expect(token.expiresAt - Date.now()).toBe(250_000)
    expect(store.get().status).toBe('signed_in')
    store.close()
  })

  it('stops with NotSignedInError when the renewal ends the session', async () => {
    vi.useFakeTimers()
    const { exchange } = exchangeOf()
    const refresh = refreshOf(400, (call) => (call >= 2 ? apiError(401, 'unauthorized') : undefined))
    const { store } = makeStore({ exchange, refresh })
    await store.start()
    await vi.advanceTimersByTimeAsync(150_000)
    await expect(store.getModuleToken('vendor-api', 'm')).rejects.toBeInstanceOf(NotSignedInError)
    expect(exchange).not.toHaveBeenCalled()
    expect(store.get()).toMatchObject({ status: 'signed_out', reason: 'expired' })
    store.close()
  })
})

describe('expiring the session', () => {
  it('ends it as expired without telling the server or the other tabs, and clears everything', async () => {
    const logout = vi.fn(async () => {})
    const post = vi.fn()
    const onCleared = vi.fn()
    const reset = vi.fn()
    const undo = registerSensitiveReset(reset)
    const channel = { onmessage: null as ((event: MessageEvent) => void) | null, postMessage: post, close: () => {} }
    const { store } = makeStore({ logout, channel, onCleared })
    await store.start()
    await store.getModuleToken('vendor-api', 'm')
    store.expire()
    expect(store.get()).toMatchObject({ status: 'signed_out', reason: 'expired', admin: null })
    expect(store.accessToken()).toBeNull()
    expect(logout).not.toHaveBeenCalled()
    expect(post).not.toHaveBeenCalled()
    expect(onCleared).toHaveBeenCalledOnce()
    expect(reset).toHaveBeenCalledOnce()
    await expect(store.getModuleToken('vendor-api', 'm')).rejects.toBeInstanceOf(NotSignedInError)
    undo()
    store.close()
  })

  it('does nothing when there is no session', async () => {
    const onCleared = vi.fn()
    const { store } = makeStore({ refresh: async () => { throw apiError(401, 'unauthorized') }, onCleared })
    await store.start()
    expect(onCleared).toHaveBeenCalledOnce()
    store.expire()
    expect(onCleared).toHaveBeenCalledOnce()
    expect(store.get()).toMatchObject({ status: 'signed_out', reason: undefined })
    store.close()
  })

  it('also ends a session that is only waiting for a new password', async () => {
    const { store } = makeStore({ refresh: async () => sessionBody({ must_change_password: true }) })
    await store.start()
    store.expire()
    expect(store.get()).toMatchObject({ status: 'signed_out', reason: 'expired' })
    store.close()
  })
})
