import { afterEach, describe, expect, it, vi } from 'vitest'
import { NetworkError } from '../api/errors'
import { registerSensitiveReset } from '../security/sensitiveState'
import { clearDrafts, saveDraft, takeDraft } from './drafts'
import { isSessionResponse } from './store'
import { apiError, fakeChannels, makeStore, sessionBody } from './testing'

afterEach(() => {
  clearDrafts()
  vi.useRealTimers()
})

describe('restoring the session on load', () => {
  it('signs in from the refresh cookie, with the role, the vendor and no storage use', async () => {
    const setItem = vi.spyOn(Storage.prototype, 'setItem')
    const { store } = makeStore()
    expect(store.getSnapshot().status).toBe('loading')
    await store.start()
    expect(store.getSnapshot()).toMatchObject({ status: 'signedIn', role: 'owner', vendor: { status: 'approved' } })
    expect(store.getAccessToken()).toBe('token-1')
    expect(setItem).not.toHaveBeenCalled()
    expect(JSON.stringify({ ...localStorage })).not.toContain('token-1')
    store.close()
  })

  it('treats an unrecognised role as staff', async () => {
    const { store } = makeStore({ refresh: async () => sessionBody({ role: 'admin' }) })
    await store.start()
    expect(store.getSnapshot().role).toBe('staff')
    store.close()
  })

  it('is signed out on a 401 and clears the caches', async () => {
    const onCleared = vi.fn()
    const { store } = makeStore({ refresh: async () => { throw apiError(401, 'unauthorized') }, onCleared })
    await store.start()
    expect(store.getSnapshot()).toMatchObject({ status: 'signedOut', expired: false })
    expect(onCleared).toHaveBeenCalledOnce()
    store.close()
  })

  it('is blocked, not signed out, for a rejected or suspended vendor', async () => {
    const { store } = makeStore({ refresh: async () => { throw apiError(403, 'vendor_not_allowed') } })
    await store.start()
    expect(store.getSnapshot().status).toBe('blocked')
    store.close()
  })

  it('is unavailable, not signed out, when the server cannot be reached; retry recovers', async () => {
    let down = true
    const { store } = makeStore({
      refresh: async () => {
        if (down) throw new NetworkError('network')
        return sessionBody()
      },
    })
    await store.start()
    expect(store.getSnapshot().status).toBe('unavailable')
    down = false
    await store.retry()
    expect(store.getSnapshot().status).toBe('signedIn')
    store.close()
  })

  it('calling start twice refreshes once', async () => {
    const refresh = vi.fn(async () => sessionBody())
    const { store } = makeStore({ refresh })
    await Promise.all([store.start(), store.start()])
    expect(refresh).toHaveBeenCalledTimes(1)
    store.close()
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
    expect(store.getAccessToken()).toBe('after-conflict')
    store.close()
  })

  it('gives up after a second 409', async () => {
    const { store } = makeStore({ refresh: async () => { throw apiError(409, 'refresh_conflict') } })
    await store.start()
    expect(store.getSnapshot().status).toBe('unavailable')
    store.close()
  })

  it('renews before the token expires', async () => {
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
    expect(store.getAccessToken()).toBe('t2')
    store.close()
  })

  it('ends the session, flagged expired, when renewal gets a 401 mid-work, and keeps unsaved drafts', async () => {
    let answer: 'ok' | 'denied' = 'ok'
    const { store } = makeStore({
      refresh: async () => {
        if (answer === 'denied') throw apiError(401, 'unauthorized')
        return sessionBody()
      },
    })
    await store.start()
    saveDraft('product:new', { name: 'Kurta' })
    answer = 'denied'
    expect(await store.renew()).toBe(false)
    expect(store.getSnapshot()).toMatchObject({ status: 'signedOut', expired: true })
    expect(store.getAccessToken()).toBeNull()
    expect(takeDraft('product:new')).toEqual({ name: 'Kurta' })
    store.close()
  })

  it('keeps the session when renewal fails for a network reason', async () => {
    let down = false
    const { store } = makeStore({
      refresh: async () => {
        if (down) throw new NetworkError('network')
        return sessionBody()
      },
    })
    await store.start()
    down = true
    expect(await store.renew()).toBe(false)
    expect(store.getSnapshot().status).toBe('signedIn')
    store.close()
  })
})

describe('renewal edge cases', () => {
  it('retries 15 seconds after a renewal the network failed, and recovers without signing out', async () => {
    vi.useFakeTimers()
    let down = false
    let calls = 0
    const { store } = makeStore({
      refresh: async () => {
        calls += 1
        if (down) throw new NetworkError('network')
        return sessionBody({ token: `t${calls}` })
      },
    })
    await store.start()
    down = true
    expect(await store.renew()).toBe(false)
    expect(calls).toBe(2)
    down = false
    await vi.advanceTimersByTimeAsync(14_000)
    expect(calls).toBe(2)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(calls).toBe(3)
    expect(store.getSnapshot().status).toBe('signedIn')
    expect(store.getAccessToken()).toBe('t3')
    store.close()
  })

  it('a server error (5xx) while signed in is treated like the network: the session stays', async () => {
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
    expect(store.getSnapshot().status).toBe('signedIn')
    expect(store.getAccessToken()).toBe('kept')
    expect(onCleared).not.toHaveBeenCalled()
    store.close()
  })

  it('blocks a vendor suspended mid-session: token, drafts and sensitive forms are gone', async () => {
    let suspended = false
    const reset = vi.fn()
    const undo = registerSensitiveReset(reset)
    const onCleared = vi.fn()
    const { store } = makeStore({
      refresh: async () => {
        if (suspended) throw apiError(403, 'vendor_not_allowed')
        return sessionBody()
      },
      onCleared,
    })
    await store.start()
    saveDraft('product:new', { name: 'Kurta' })
    suspended = true
    expect(await store.renew()).toBe(false)
    expect(store.getSnapshot()).toMatchObject({ status: 'blocked', user: null, vendor: null, role: null })
    expect(store.getAccessToken()).toBeNull()
    expect(takeDraft('product:new')).toBeUndefined()
    expect(reset).toHaveBeenCalledOnce()
    expect(onCleared).toHaveBeenCalledOnce()
    undo()
    store.close()
  })

  it('ends the session on an answer it does not understand, rather than keeping a half session', async () => {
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
    expect(store.getSnapshot()).toMatchObject({ status: 'signedOut', expired: true })
    expect(store.getAccessToken()).toBeNull()
    store.close()
  })

  it('ignores a refresh that answers after the store was closed', async () => {
    let answer: (value: ReturnType<typeof sessionBody>) => void = () => {}
    const { store } = makeStore({ refresh: () => new Promise((resolve) => { answer = resolve }) })
    const started = store.start()
    store.close()
    answer(sessionBody({ token: 'too-late' }))
    await started
    expect(store.getAccessToken()).toBeNull()
    expect(store.getSnapshot().status).toBe('loading')
  })

  it('stops renewing after logout: no refresh fires once the session is over', async () => {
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
    const refresh = vi.fn(async () => sessionBody({ expires_in: 0 }))
    const { store } = makeStore({ refresh })
    await store.start()
    await vi.advanceTimersByTimeAsync(999)
    expect(refresh).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(2)
    expect(refresh).toHaveBeenCalledTimes(2)
    store.close()
  })
})

// The shell's guards (apps/shazlo-one/src/session/store.ts), ported: a refresh sent before the session
// ended must not sign the tab back in when it answers.
/** Lets a renewal send its request: it takes its turn first. */
const sent = async () => {
  for (let i = 0; i < 10; i += 1) await Promise.resolve()
}

describe('a sign-out while a renewal is under way', () => {
  type Body = ReturnType<typeof sessionBody>

  /** The first refresh (on load) answers at once; the next waits until the test answers it. */
  function pendingSecondRefresh() {
    const pending = { answer: (_value: Body) => {}, fail: (_error: unknown) => {} }
    let calls = 0
    const refresh = () => {
      calls += 1
      if (calls === 1) return Promise.resolve(sessionBody({ token: 't1' }))
      return new Promise<Body>((resolve, reject) => {
        pending.answer = resolve
        pending.fail = reject
      })
    }
    return { refresh, pending }
  }

  it('is not undone when the refresh answers afterwards', async () => {
    const { refresh, pending } = pendingSecondRefresh()
    const { store } = makeStore({ refresh })
    await store.start()
    const renewing = store.renew()
    await sent()
    await store.logout()
    pending.answer(sessionBody({ token: 'too-late' }))
    expect(await renewing).toBe(false)
    expect(store.getSnapshot()).toMatchObject({ status: 'signedOut', signedOutByUser: true, user: null, vendor: null })
    expect(store.getAccessToken()).toBeNull()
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
    expect(store.getSnapshot().status).toBe('signedOut')
    expect(store.getAccessToken()).toBeNull()
    store.close()
  })

  it('from another tab wins over this tab’s renewal', async () => {
    const channel = fakeChannels()
    const { refresh, pending } = pendingSecondRefresh()
    const a = makeStore({ channel: channel() }).store
    const b = makeStore({ channel: channel(), refresh }).store
    await Promise.all([a.start(), b.start()])
    const renewing = b.renew()
    await sent()
    await a.logout()
    pending.answer(sessionBody({ token: 'too-late' }))
    expect(await renewing).toBe(false)
    expect(b.getSnapshot()).toMatchObject({ status: 'signedOut', signedOutByUser: true })
    expect(b.getAccessToken()).toBeNull()
    a.close()
    b.close()
  })

  it('keeps the seller’s choice when the refresh then fails with a 401', async () => {
    const onCleared = vi.fn()
    const { refresh, pending } = pendingSecondRefresh()
    const { store } = makeStore({ refresh, onCleared })
    await store.start()
    const renewing = store.renew()
    await sent()
    await store.logout()
    pending.fail(apiError(401, 'unauthorized'))
    await renewing
    expect(store.getSnapshot()).toMatchObject({ status: 'signedOut', signedOutByUser: true, expired: false })
    expect(onCleared).toHaveBeenCalledOnce()
    store.close()
  })

  it('schedules no retry when the refresh then fails on the network', async () => {
    vi.useFakeTimers()
    const { refresh, pending } = pendingSecondRefresh()
    const spy = vi.fn(refresh)
    const { store } = makeStore({ refresh: spy })
    await store.start()
    const renewing = store.renew()
    await sent()
    await store.logout()
    pending.fail(new NetworkError('network'))
    await renewing
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(spy).toHaveBeenCalledTimes(2)
    expect(store.getSnapshot()).toMatchObject({ status: 'signedOut', signedOutByUser: true })
    store.close()
  })

  it('a vendor blocked meanwhile stays blocked', async () => {
    const { refresh, pending } = pendingSecondRefresh()
    const { store } = makeStore({ refresh })
    await store.start()
    const renewing = store.renew()
    await sent()
    // Another call answered 403 vendor_not_allowed while the refresh was on its way.
    store.markBlocked()
    pending.answer(sessionBody({ token: 'too-late' }))
    expect(await renewing).toBe(false)
    expect(store.getSnapshot().status).toBe('blocked')
    expect(store.getAccessToken()).toBeNull()
    store.close()
  })

  it('still restores this tab when another tab signs in again before the old renewal answers', async () => {
    const channel = fakeChannels()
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
    const a = makeStore({ channel: channel() }).store
    const b = makeStore({ channel: channel(), refresh }).store
    await Promise.all([a.start(), b.start()])
    const renewing = b.renew()
    await sent()
    await a.logout()
    a.signIn(sessionBody({ token: 'a-again' }))
    // The new refresh waits for the old one, so the two never race for the cookie.
    expect(calls).toBe(2)
    answer(sessionBody({ token: 'stale' }))
    expect(await renewing).toBe(false)
    await vi.waitFor(() => expect(b.getSnapshot().status).toBe('signedIn'))
    expect(b.getAccessToken()).toBe('t3')
    a.close()
    b.close()
  })

  it('stays signed out when the other tab signs in and out again while the old renewal is still on its way', async () => {
    const channel = fakeChannels()
    let answer: (value: Body) => void = () => {}
    let calls = 0
    // The other tab's last sign-out could not reach the server, so the cookie still works.
    const refresh = vi.fn(() => {
      calls += 1
      if (calls === 2) {
        return new Promise<Body>((resolve) => {
          answer = resolve
        })
      }
      return Promise.resolve(sessionBody({ token: `t${calls}` }))
    })
    const a = makeStore({ channel: channel(), logout: async () => { throw new NetworkError('network') } }).store
    const b = makeStore({ channel: channel(), refresh }).store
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
    expect(b.getSnapshot()).toMatchObject({ status: 'signedOut', signedOutByUser: true })
    expect(b.getAccessToken()).toBeNull()
    expect(refresh).toHaveBeenCalledTimes(2)
    a.close()
    b.close()
  })

  it('ends in whatever the seller did last, however sign-ins, sign-outs and renewals interleave', async () => {
    const channel = fakeChannels()
    const answers: Array<() => void> = []
    let n = 0
    // Every refresh waits until the test answers it, so the answers can come in any order.
    const refresh = () =>
      new Promise<Body>((resolve) => {
        const token = `r${(n += 1)}`
        answers.push(() => resolve(sessionBody({ token })))
      })
    const a = makeStore({ channel: channel(), logout: async () => { throw new NetworkError('network') } }).store
    const b = makeStore({ channel: channel(), refresh }).store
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
    expect(b.getSnapshot()).toMatchObject({ status: 'signedOut', signedOutByUser: true })
    expect(b.getAccessToken()).toBeNull()
    a.close()
    b.close()
  })
})

// The refresh cookie is shared by every tab: another person may have signed in with it since.
describe('a renewal that brings someone else', () => {
  function renewingTo(next: Parameters<typeof sessionBody>[0] & { userId?: string; vendorId?: string }) {
    const onCleared = vi.fn()
    let n = 0
    const refresh = async () => {
      n += 1
      if (n === 1) return sessionBody({ token: 't1' })
      const body = sessionBody({ token: 't2', ...next })
      return { ...body, user: { ...body.user, id: next.userId ?? body.user.id }, vendor: { ...body.vendor, id: next.vendorId ?? body.vendor.id } }
    }
    return { onCleared, ...makeStore({ refresh, onCleared }) }
  }

  it.each([
    ['another user', { userId: 'u2', email: 'staff@other.test' }],
    ['another vendor', { vendorId: 'v2', vendorName: 'Other Brand' }],
    ['another role', { role: 'staff' }],
  ])('drops the caches, drafts and sensitive forms when it brings %s', async (_name, next) => {
    const reset = vi.fn()
    const undo = registerSensitiveReset(reset)
    const { store, onCleared } = renewingTo(next)
    await store.start()
    saveDraft('apply', { brand: 'Kalki' })
    // The new session is taken, but the renewal says no: whatever asked for it (a request that got a
    // 401) was made for the previous one and must not be sent again with the new token.
    expect(await store.renew()).toBe(false)
    expect(store.getSnapshot().status).toBe('signedIn')
    expect(store.getAccessToken()).toBe('t2')
    expect(onCleared).toHaveBeenCalledOnce()
    expect(reset).toHaveBeenCalledOnce()
    expect(takeDraft('apply')).toBeUndefined()
    undo()
    store.close()
  })

  it('keeps them when it brings the same user of the same vendor with the same role', async () => {
    const reset = vi.fn()
    const undo = registerSensitiveReset(reset)
    const { store, onCleared } = renewingTo({ vendorName: 'Brand, renamed' })
    await store.start()
    saveDraft('apply', { brand: 'Kalki' })
    expect(await store.renew()).toBe(true)
    expect(onCleared).not.toHaveBeenCalled()
    expect(reset).not.toHaveBeenCalled()
    expect(takeDraft('apply')).toEqual({ brand: 'Kalki' })
    undo()
    store.close()
  })

  it('clears nothing more when a signed-out tab signs in', async () => {
    const onCleared = vi.fn()
    const { store } = makeStore({ refresh: async () => { throw apiError(401, 'unauthorized') }, onCleared })
    await store.start()
    expect(onCleared).toHaveBeenCalledOnce()
    store.signIn(sessionBody({ role: 'staff' }))
    expect(onCleared).toHaveBeenCalledOnce()
    store.close()
  })
})

// A session that runs out keeps the unsaved forms for the next sign-in: only if that is the same seller.
describe('a sign-in after the session ran out', () => {
  function expiredStore() {
    const onCleared = vi.fn()
    let n = 0
    const { store } = makeStore({
      refresh: async () => {
        n += 1
        if (n === 1) return sessionBody({ token: 't1' })
        throw apiError(401, 'unauthorized')
      },
      onCleared,
    })
    return { store, onCleared }
  }

  it('by another seller drops the drafts the first one left', async () => {
    const { store, onCleared } = expiredStore()
    await store.start()
    saveDraft('product:new', { name: 'X kurta' })
    expect(await store.renew()).toBe(false)
    expect(store.getSnapshot()).toMatchObject({ status: 'signedOut', expired: true })
    expect(onCleared).toHaveBeenCalledOnce()
    const other = sessionBody({ token: 'tY', email: 'y@other.test' })
    store.signIn({ ...other, user: { ...other.user, id: 'uY' }, vendor: { ...other.vendor, id: 'vY' } })
    expect(takeDraft('product:new')).toBeUndefined()
    expect(onCleared).toHaveBeenCalledTimes(2)
    store.close()
  })

  it('by the same seller keeps them', async () => {
    const { store, onCleared } = expiredStore()
    await store.start()
    saveDraft('product:new', { name: 'X kurta' })
    await store.renew()
    store.signIn(sessionBody({ token: 't-again' }))
    expect(takeDraft('product:new')).toEqual({ name: 'X kurta' })
    expect(onCleared).toHaveBeenCalledOnce()
    store.close()
  })

  it('after a sign-out clears nothing more: the sign-out already did', async () => {
    const onCleared = vi.fn()
    const { store } = makeStore({ onCleared })
    await store.start()
    await store.logout()
    expect(onCleared).toHaveBeenCalledOnce()
    const other = sessionBody({ token: 'tY' })
    store.signIn({ ...other, user: { ...other.user, id: 'uY' } })
    expect(onCleared).toHaveBeenCalledOnce()
    store.close()
  })
})

// A sign-in in this tab starts a session of its own: a renewal from before it belongs to nobody.
describe('a sign-in here while a renewal is under way', () => {
  type Body = ReturnType<typeof sessionBody>

  async function renewalFromAnotherTab() {
    const channel = fakeChannels()
    const pending = { answer: (_value: Body) => {}, fail: (_error: unknown) => {} }
    let n = 0
    const a = makeStore({
      channel: channel(),
      refresh: () => {
        n += 1
        if (n === 1) return Promise.reject(apiError(401, 'unauthorized'))
        return new Promise<Body>((resolve, reject) => {
          pending.answer = resolve
          pending.fail = reject
        })
      },
    }).store
    const b = makeStore({ channel: channel() }).store
    await a.start()
    // Another tab signs in: this one starts a renewal with the cookie...
    b.signIn(sessionBody({ token: 'tB' }))
    // ...and before it answers, the seller signs in here with another account.
    const mine = sessionBody({ token: 'tA' })
    a.signIn({ ...mine, user: { ...mine.user, id: 'uA' }, vendor: { ...mine.vendor, id: 'vA' } })
    return { a, b, pending }
  }

  it('is not signed out when that renewal is refused', async () => {
    const { a, b, pending } = await renewalFromAnotherTab()
    pending.fail(apiError(401, 'unauthorized'))
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(a.getSnapshot()).toMatchObject({ status: 'signedIn', user: { id: 'uA' } })
    expect(a.getAccessToken()).toBe('tA')
    a.close()
    b.close()
  })

  it('keeps its own session when that renewal brings another', async () => {
    const { a, b, pending } = await renewalFromAnotherTab()
    pending.answer(sessionBody({ token: 'tB-cookie' }))
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(a.getSnapshot()).toMatchObject({ status: 'signedIn', user: { id: 'uA' } })
    expect(a.getAccessToken()).toBe('tA')
    a.close()
    b.close()
  })
})

describe('starting again after close (a hot reload runs the provider’s effect again)', () => {
  it('renews a session that no longer holds a token, instead of staying signed in without one', async () => {
    let n = 0
    const { store } = makeStore({ refresh: async () => sessionBody({ token: `t${(n += 1)}` }) })
    await store.start()
    store.close()
    expect(store.getAccessToken()).toBeNull()
    await store.start()
    expect(n).toBe(2)
    expect(store.getSnapshot().status).toBe('signedIn')
    expect(store.getAccessToken()).toBe('t2')
    store.close()
  })

  it('does not refresh twice when it is closed and started again while the first refresh is on its way (StrictMode)', async () => {
    let n = 0
    const { store } = makeStore({ refresh: async () => sessionBody({ token: `t${(n += 1)}` }) })
    const first = store.start()
    store.close()
    await Promise.all([first, store.start()])
    expect(n).toBe(1)
    expect(store.getAccessToken()).toBe('t1')
    store.close()
  })
})

describe('messages from other tabs', () => {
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
    expect(store.getSnapshot().status).toBe('signedIn')
    expect(refresh).toHaveBeenCalledOnce()
    expect(onCleared).not.toHaveBeenCalled()
    store.close()
  })

  it('a logout from another tab while already signed out changes nothing', async () => {
    const channel = { onmessage: null as ((event: MessageEvent) => void) | null, postMessage: () => {}, close: () => {} }
    const onCleared = vi.fn()
    const { store } = makeStore({ channel, refresh: async () => { throw apiError(401, 'unauthorized') }, onCleared })
    await store.start()
    expect(onCleared).toHaveBeenCalledOnce()
    channel.onmessage?.({ data: { type: 'logout' } } as MessageEvent)
    expect(onCleared).toHaveBeenCalledOnce()
    expect(store.getSnapshot()).toMatchObject({ status: 'signedOut', signedOutByUser: false })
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

describe('isSessionResponse', () => {
  it.each([
    ['null', null],
    ['a string', 'token'],
    ['no token', { ...sessionBody(), access_token: undefined }],
    ['a numeric token', { ...sessionBody(), access_token: 5 }],
    ['expires_in as text', { ...sessionBody(), expires_in: '900' }],
    ['no user', { ...sessionBody(), user: null }],
    ['no vendor', { ...sessionBody(), vendor: undefined }],
  ])('refuses %s', (_name, value) => expect(isSessionResponse(value)).toBe(false))

  it('accepts a session', () => expect(isSessionResponse(sessionBody())).toBe(true))
})

describe('sensitive form state', () => {
  it('is cleared when the session ends, by logout or by expiry', async () => {
    const reset = vi.fn()
    const undo = registerSensitiveReset(reset)
    const { store } = makeStore()
    await store.start()
    await store.logout()
    expect(reset).toHaveBeenCalledTimes(1)
    const expiring = makeStore({ refresh: async () => { throw apiError(401, 'unauthorized') } })
    await expiring.store.start()
    expect(reset).toHaveBeenCalledTimes(2)
    undo()
    store.close()
    expiring.store.close()
  })
})

describe('signing in on a store that was never started', () => {
  it('still renews the token before it expires', async () => {
    vi.useFakeTimers()
    const refresh = vi.fn(async () => sessionBody({ token: 'renewed', expires_in: 900 }))
    const { store } = makeStore({ refresh })
    store.signIn(sessionBody({ token: 'first', expires_in: 900 }))
    expect(store.getSnapshot().status).toBe('signedIn')
    await vi.advanceTimersByTimeAsync(721_000)
    expect(refresh).toHaveBeenCalledOnce()
    expect(store.getAccessToken()).toBe('renewed')
    store.close()
  })

  it('still tells the other tabs, and signs out properly', async () => {
    const channel = fakeChannels()
    const other = makeStore({ channel: channel() })
    await other.store.start()
    const logout = vi.fn(async () => {})
    const { store } = makeStore({ channel: channel(), logout })
    store.signIn(sessionBody())
    await store.logout()
    expect(logout).toHaveBeenCalledOnce()
    expect(store.getSnapshot()).toMatchObject({ status: 'signedOut', signedOutByUser: true })
    expect(other.store.getSnapshot().status).toBe('signedOut')
    other.store.close()
    store.close()
  })

  it('does not refresh again when it is started afterwards', async () => {
    const refresh = vi.fn(async () => sessionBody())
    const { store } = makeStore({ refresh })
    store.signIn(sessionBody({ token: 'from-login' }))
    await store.start()
    expect(refresh).not.toHaveBeenCalled()
    expect(store.getAccessToken()).toBe('from-login')
    store.close()
  })
})

describe('logout and other tabs', () => {
  it('logout calls the server, clears token, caches and drafts, and still ends if the call fails', async () => {
    const logout = vi.fn(async () => { throw new NetworkError('network') })
    const onCleared = vi.fn()
    const { store } = makeStore({ logout, onCleared })
    await store.start()
    saveDraft('k', 1)
    await store.logout()
    expect(logout).toHaveBeenCalledOnce()
    expect(store.getSnapshot()).toMatchObject({ status: 'signedOut', expired: false })
    expect(store.getAccessToken()).toBeNull()
    expect(onCleared).toHaveBeenCalled()
    expect(takeDraft('k')).toBeUndefined()
    store.close()
  })

  it('remembers that the user signed out, as opposed to the session running out', async () => {
    const { store } = makeStore()
    await store.start()
    await store.logout()
    expect(store.getSnapshot()).toMatchObject({ status: 'signedOut', signedOutByUser: true, expired: false })
    const expiring = makeStore({ refresh: async () => { throw apiError(401, 'unauthorized') } })
    await expiring.store.start()
    expect(expiring.store.getSnapshot().signedOutByUser).toBe(false)
    store.close()
    expiring.store.close()
  })

  it('a logout in one tab signs out the other, which does not call the server again', async () => {
    const channel = fakeChannels()
    const a = makeStore({ channel: channel() })
    const logoutB = vi.fn(async () => {})
    const b = makeStore({ channel: channel(), logout: logoutB })
    await Promise.all([a.store.start(), b.store.start()])
    await a.store.logout()
    expect(b.store.getSnapshot().status).toBe('signedOut')
    expect(logoutB).not.toHaveBeenCalled()
    a.store.close()
    b.store.close()
  })

  it('a login in one tab makes the other renew with its own cookie, never receiving a token', async () => {
    const channel = fakeChannels()
    let cookieValid = false
    const a = makeStore({ channel: channel(), refresh: async () => { throw apiError(401, 'unauthorized') } })
    const b = makeStore({
      channel: channel(),
      refresh: async () => {
        if (!cookieValid) throw apiError(401, 'unauthorized')
        return sessionBody({ token: 'tab-b-own-token' })
      },
    })
    await Promise.all([a.store.start(), b.store.start()])
    expect(b.store.getSnapshot().status).toBe('signedOut')
    cookieValid = true
    a.store.signIn(sessionBody({ token: 'tab-a-token' }))
    await vi.waitFor(() => expect(b.store.getSnapshot().status).toBe('signedIn'))
    expect(b.store.getAccessToken()).toBe('tab-b-own-token')
    a.store.close()
    b.store.close()
  })

  it('only ever sends the words login and logout between tabs', async () => {
    const sent: unknown[] = []
    const channel = { onmessage: null, postMessage: (d: unknown) => sent.push(d), close: () => {} }
    const { store } = makeStore({ channel })
    await store.start()
    store.signIn(sessionBody({ token: 'secret-token' }))
    await store.logout()
    expect(sent).toEqual([{ type: 'login' }, { type: 'logout' }])
    expect(JSON.stringify(sent)).not.toContain('secret-token')
    store.close()
  })
})
