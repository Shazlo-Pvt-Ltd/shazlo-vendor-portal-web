import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '../api/http'
import { createTurns, SIGN_OUT_PENDING_KEY, TurnTimeoutError } from './signOut'
import { CHANGE_TIMEOUT_MS, PAGE_LOAD_WAIT_MS, REFRESH_TIMEOUT_MS, RENEWAL_TURN_MS, SIGN_IN_WAIT_MS, SIGN_OUT_TIMEOUT_MS } from './store'
import { apiError, fakeChannels, fakeLocks, makeStore, sessionBody } from './testing'

const offline = () => new ApiError(0, 'network_error', 'offline')
const pending = () => localStorage.getItem(SIGN_OUT_PENDING_KEY) !== null

/** The browser's refresh cookie and the service behind it, shared by the tabs and page loads of a test. */
function fakeService() {
  const service = {
    /** The session the cookie belongs to; null when there is none. */
    cookie: 'first' as string | null,
    /** What a sign-out meets instead of the service, if anything. */
    fault: null as (() => Promise<never>) | null,
    calls: [] as string[],
    refresh: async (_signal?: AbortSignal) => {
      service.calls.push('refresh')
      if (service.cookie === null) throw apiError(401, 'unauthorized')
      return sessionBody({ token: service.cookie })
    },
    logout: async () => {
      service.calls.push('logout')
      if (service.fault) return service.fault()
      service.cookie = null
    },
    /** A login or change-password call: its answer brings a new cookie. */
    startSession: async (name: string) => {
      service.calls.push(name)
      service.cookie = name
      return sessionBody({ token: name })
    },
  }
  return service
}

let service: ReturnType<typeof fakeService>
let channels: ReturnType<typeof fakeChannels>
const stores: Array<ReturnType<typeof makeStore>['store']> = []

/** A tab of the browser, or the same tab after a reload. */
function openTab(conflictWaitMs = 0) {
  const { store } = makeStore({ conflictWaitMs, refresh: (signal) => service.refresh(signal), logout: () => service.logout(), channel: channels() })
  stores.push(store)
  return store
}

const useLocks = () => Object.defineProperty(navigator, 'locks', { configurable: true, value: fakeLocks() })
/** Browsers order the requests with Web Locks; one without them, like jsdom, only within a page. */
const ORDERINGS: Array<[string, () => void]> = [
  ['with Web Locks', useLocks],
  ['without Web Locks', () => {}],
]

beforeEach(() => {
  service = fakeService()
  channels = fakeChannels()
})
afterEach(() => {
  for (const store of stores.splice(0)) store.close()
  Reflect.deleteProperty(navigator, 'locks')
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe.each(ORDERINGS)('a sign-out the server did not confirm, %s', (_name, order) => {
  beforeEach(order)

  it('survives a reload: no session is restored, and the sign-out is finished once the server answers', async () => {
    const tab = openTab()
    await tab.start()
    service.fault = async () => { throw offline() }
    await tab.logout()
    expect(tab.get()).toMatchObject({ status: 'signed_out', signOutUnconfirmed: true })

    service.calls = []
    const reloaded = openTab()
    await reloaded.start()
    expect(service.calls).toEqual(['logout'])
    expect(reloaded.get()).toMatchObject({ status: 'signed_out', signOutUnconfirmed: true })
    expect(reloaded.accessToken()).toBeNull()

    service.fault = null
    service.calls = []
    const later = openTab()
    await later.start()
    expect(service.calls).toEqual(['logout'])
    expect(later.get().status).toBe('signed_out')
    expect(later.get().signOutUnconfirmed ?? false).toBe(false)
    expect(service.cookie).toBeNull()
    expect(pending()).toBe(false)
  })

  it.each([
    ['nothing answered', () => offline()],
    ['a 403', () => apiError(403, 'origin_not_allowed')],
    ['a 429', () => apiError(429, 'rate_limited')],
    ['a gateway’s 502', () => apiError(502, 'http_502')],
    ['a gateway’s 503', () => apiError(503, 'http_503')],
  ])('is still owed after %s', async (_name, error) => {
    const tab = openTab()
    await tab.start()
    service.fault = async () => { throw error() }
    await tab.logout()
    expect(pending()).toBe(true)
    expect(tab.get().signOutUnconfirmed).toBe(true)
  })

  it('is not owed after the service’s own 503, which clears the cookie', async () => {
    const tab = openTab()
    await tab.start()
    service.fault = async () => { throw apiError(503, 'service_unavailable') }
    await tab.logout()
    expect(pending()).toBe(false)
    expect(tab.get().signOutUnconfirmed ?? false).toBe(false)
  })

  it('keeps every way to refresh closed: retry and renew ask for the sign-out first', async () => {
    const tab = openTab()
    await tab.start()
    service.fault = async () => { throw offline() }
    await tab.logout()
    service.calls = []
    await tab.retry()
    expect(await tab.renew()).toBe(false)
    expect(service.calls).toEqual(['logout', 'logout'])
    expect(tab.get().status).toBe('signed_out')
  })

  it('ends a tab that missed it, instead of renewing its session', async () => {
    const tab = openTab()
    const { store: missed } = makeStore({ refresh: () => service.refresh(), logout: () => service.logout(), channel: fakeChannels()() })
    stores.push(missed)
    await Promise.all([tab.start(), missed.start()])
    service.fault = async () => { throw offline() }
    await tab.logout()
    expect(missed.get().status).toBe('signed_in')
    expect(await missed.renew()).toBe(false)
    expect(missed.get().status).toBe('signed_out')
    expect(missed.accessToken()).toBeNull()
  })
})

describe.each(ORDERINGS)('a sign-out the server is slow to answer, %s', (_name, order) => {
  beforeEach(order)

  it('ends the session here and in the other tabs at once, and gives up waiting after a few seconds', async () => {
    vi.useFakeTimers()
    const [tab, other] = [openTab(), openTab()]
    await Promise.all([tab.start(), other.start()])
    service.fault = () => new Promise<never>(() => {})
    const leaving = tab.logout()
    for (const store of [tab, other]) {
      expect(store.get().status).toBe('signed_out')
      expect(store.accessToken()).toBeNull()
    }
    // Remembered before the answer, so closing the page now does not lose it.
    expect(pending()).toBe(true)
    await vi.advanceTimersByTimeAsync(SIGN_OUT_TIMEOUT_MS)
    await leaving
    expect(tab.get()).toMatchObject({ status: 'signed_out', signOutUnconfirmed: true })
  })

  it('holds the next sign-in back until it has finished, so it cannot end the new session', async () => {
    const tab = openTab()
    await tab.start()
    let finish = () => {}
    const answered = new Promise<void>((resolve) => { finish = resolve })
    const { store: slow } = makeStore({
      refresh: () => service.refresh(),
      logout: async () => {
        await answered
        await service.logout()
      },
      channel: channels(),
    })
    stores.push(slow)
    await slow.start()
    const leaving = slow.logout()
    const entering = slow.signInWith(() => service.startSession('second'))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(service.calls).toEqual(['refresh', 'refresh'])
    finish()
    await Promise.all([leaving, entering])
    expect(service.calls.slice(2, 4)).toEqual(['logout', 'second'])
    expect(service.cookie).toBe('second')
    expect(slow.get().status).toBe('signed_in')
  })
})

describe.each(ORDERINGS)('a sign-in after a sign-out that is still owed, %s', (_name, order) => {
  beforeEach(order)

  async function owed() {
    const tab = openTab()
    await tab.start()
    service.fault = async () => { throw offline() }
    await tab.logout()
    service.fault = null
    service.calls = []
    return tab
  }

  it('settles it: nothing ends the new session afterwards', async () => {
    const tab = await owed()
    await tab.signInWith(() => service.startSession('second'))
    expect(pending()).toBe(false)
    expect(tab.get().signOutUnconfirmed ?? false).toBe(false)
    const reloaded = openTab()
    await reloaded.start()
    expect(service.calls).not.toContain('logout')
    expect(reloaded.accessToken()).toBe('second')
  })

  it('leaves it owed when it fails', async () => {
    const tab = await owed()
    await expect(tab.signInWith(async () => { throw apiError(401, 'invalid_credentials') })).rejects.toMatchObject({ status: 401 })
    expect(pending()).toBe(true)
  })

  it('in another tab is followed here even while storage still shows the old flag', async () => {
    const tab = await owed()
    const stale = localStorage.getItem(SIGN_OUT_PENDING_KEY)!
    const sender = channels()
    service.cookie = 'second'
    sender.postMessage({ type: 'login' })
    await vi.waitFor(() => expect(tab.accessToken()).toBe('second'))
    expect(localStorage.getItem(SIGN_OUT_PENDING_KEY)).toBe(stale)
    expect(service.calls).not.toContain('logout')
  })
})

describe.each(ORDERINGS)('a password change that answers late, %s', (_name, order) => {
  beforeEach(order)

  /** A change under way; `answer` lets the server finish it. */
  function changing(tab: ReturnType<typeof openTab>) {
    let answer = () => {}
    const gate = new Promise<void>((resolve) => { answer = resolve })
    const taken = tab.replaceSessionWith(async () => {
      await gate
      return service.startSession('changed')
    })
    return { answer, taken }
  }

  it('is taken when nothing happened meanwhile', async () => {
    const tab = openTab()
    await tab.start()
    const { answer, taken } = changing(tab)
    answer()
    expect(await taken).toBe(true)
    expect(tab.accessToken()).toBe('changed')
  })

  it.each(['here', 'in another tab'])('does not undo a sign-out made %s, and its session is ended too', async (where) => {
    const [tab, other] = [openTab(), openTab()]
    await Promise.all([tab.start(), other.start()])
    const { answer, taken } = changing(tab)
    const leaving = (where === 'here' ? tab : other).logout()
    answer()
    expect(await taken).toBe(false)
    await leaving
    for (const store of [tab, other]) {
      expect(store.get().status).toBe('signed_out')
      expect(store.accessToken()).toBeNull()
    }
    expect(service.cookie).toBeNull()
    expect(pending()).toBe(false)
  })

  it('ends its session even when the sign-out had stopped waiting for it', async () => {
    vi.useFakeTimers()
    const tab = openTab()
    await tab.start()
    const { answer, taken } = changing(tab)
    const leaving = tab.logout()
    await vi.advanceTimersByTimeAsync(SIGN_OUT_TIMEOUT_MS)
    await leaving
    answer()
    expect(await taken).toBe(false)
    expect(service.cookie).toBeNull()
    expect(tab.get().status).toBe('signed_out')
  })

  /** A change that hangs, and a server that answers it only after the browser has given it up. */
  function hanging(tab: ReturnType<typeof openTab>, answersAnyway = false) {
    let signal!: AbortSignal
    let answer = () => {}
    const taken = tab.replaceSessionWith((given) => new Promise((resolve, reject) => {
      signal = given
      answer = () => {
        if (signal.aborted && !answersAnyway) return
        void service.startSession('changed').then(resolve)
      }
      if (!answersAnyway) given.addEventListener('abort', () => reject(offline()))
    }))
    return { taken, answer: () => answer(), signal: () => signal }
  }

  it.each(['here', 'in another tab'])('is given up at a sign-out %s, so the next sign-in neither waits for it nor loses its cookie', async (where) => {
    const [tab, other] = [openTab(), openTab()]
    await Promise.all([tab.start(), other.start()])
    const change = hanging(tab)
    await vi.waitFor(() => expect(change.signal()).toBeDefined())
    const leaving = (where === 'here' ? tab : other).logout()
    expect(change.signal().aborted).toBe(true)
    expect(await change.taken).toBe(false)
    await leaving
    await tab.signInWith(() => service.startSession('second'))
    change.answer()
    await tab.renew()
    expect(service.cookie).toBe('second')
    expect(tab.accessToken()).toBe('second')
  })

  it('never comes back as the session of whoever signed in since, should its answer be taken all the same', async () => {
    const tab = openTab()
    await tab.start()
    const change = hanging(tab, true)
    await vi.waitFor(() => expect(change.signal()).toBeDefined())
    await tab.logout()
    expect(await change.taken).toBe(false)
    await tab.signInWith(() => service.startSession('second'))
    change.answer()
    // The new session's cookie is gone from the browser: ask for a sign-in, and end the one that replaced it.
    await vi.waitFor(() => expect(service.cookie).toBeNull())
    await vi.waitFor(() => expect(pending()).toBe(false))
    expect(tab.get().status).toBe('signed_out')
    expect(tab.accessToken()).toBeNull()
  })

  it('is given up when it takes too long, and the session stays', async () => {
    vi.useFakeTimers()
    const tab = openTab()
    await tab.start()
    const change = hanging(tab)
    const refused = expect(change.taken).rejects.toThrow('took too long')
    await vi.advanceTimersByTimeAsync(CHANGE_TIMEOUT_MS)
    await refused
    expect(change.signal().aborted).toBe(true)
    expect(tab.get().status).toBe('signed_in')
  })

  it('is not sent at all when the sign-out came while it waited its turn', async () => {
    const tab = openTab()
    await tab.start()
    const first = hanging(tab)
    const second = tab.replaceSessionWith(() => service.startSession('changed'))
    await vi.waitFor(() => expect(first.signal()).toBeDefined())
    await tab.logout()
    expect(await second).toBe(false)
    expect(service.calls).not.toContain('changed')
  })

  it('still signs in when the old session was refused meanwhile, because the change ends it', async () => {
    const tab = openTab()
    await tab.start()
    service.cookie = null
    const refused = tab.renew()
    const { answer, taken } = changing(tab)
    await refused
    expect(tab.get().status).toBe('signed_out')
    answer()
    expect(await taken).toBe(true)
    expect(tab.accessToken()).toBe('changed')
  })
})

const tick = () => new Promise((resolve) => setTimeout(resolve, 20))

describe.each(ORDERINGS)('a renewal and a password change, %s', (name, order) => {
  beforeEach(order)

  /**
   * A browser's cookie jar and a server that commits a password change (`change`) at once and answers it
   * later (`answer`). A refresh with the old cookie is refused, and that answer, which clears the cookie by
   * name, comes last.
   */
  function slowChange() {
    const jar = { cookie: 'first' as string | null, sent: [] as Array<string | null> }
    let valid = 'first'
    let answer = () => {}
    const answered = new Promise<void>((resolve) => { answer = resolve })
    service.refresh = async (signal?: AbortSignal) => {
      const cookie = jar.cookie
      jar.sent.push(cookie)
      if (cookie === valid) return sessionBody({ token: valid })
      await answered
      await tick()
      if (signal?.aborted) throw offline()
      jar.cookie = null
      throw apiError(401, 'invalid_refresh_token')
    }
    const change = async () => {
      valid = 'changed'
      await answered
      jar.cookie = 'changed'
      return sessionBody({ token: 'changed' })
    }
    return { jar, change, answer, isCommitted: () => valid === 'changed' }
  }

  /** Two tabs, the first with a password change the server has committed but not answered yet. */
  async function committed() {
    const { jar, change, answer, isCommitted } = slowChange()
    const [tab, other] = [openTab(), openTab()]
    await tab.start()
    await other.start()
    const taken = tab.replaceSessionWith(change)
    await vi.waitFor(() => expect(isCommitted()).toBe(true))
    jar.sent = []
    return { jar, tab, other, taken, answer }
  }

  it('started before the answer sends no old cookie, whose refusal would clear the new one, and no needless refresh', async () => {
    const { jar, tab, taken, answer } = await committed()
    const renewing = tab.renew()
    await tick()
    answer()
    expect(await taken).toBe(true)
    // The change brought the new token: a call that got a 401 is sent again with it.
    expect(await renewing).toBe(true)
    await tick()
    await tick()
    expect(jar).toEqual({ cookie: 'changed', sent: [] })
    expect(await tab.renew()).toBe(true)
    expect(jar.sent).toEqual(['changed'])
    expect(tab.get().status).toBe('signed_in')
  })

  // Without Web Locks a page cannot order another tab's requests.
  it.runIf(name === 'with Web Locks')('started in another tab waits for the new cookie', async () => {
    const { jar, other, taken, answer } = await committed()
    const renewing = other.renew()
    await tick()
    expect(jar.sent).toEqual([])
    answer()
    expect(await taken).toBe(true)
    expect(await renewing).toBe(true)
    expect(jar).toEqual({ cookie: 'changed', sent: ['changed'] })
    expect(other.accessToken()).toBe('changed')
  })

  it.each(['someone else signed in', 'the session ended'])('started before it says no when %s instead', async (what) => {
    const tab = openTab()
    await tab.start()
    let answer = () => {}
    const answered = new Promise<void>((resolve) => { answer = resolve })
    const entering = tab.signInWith(async () => {
      await answered
      return sessionBody({ token: 'other', admin: { id: 'a2' } })
    })
    const renewing = tab.renew()
    if (what === 'the session ended') void tab.logout()
    answer()
    expect(await renewing).toBe(false)
    await entering
  })

  it('behind more requests than it waits for is put off, not sent with the old cookie', async () => {
    vi.useFakeTimers()
    const { jar, change, answer, isCommitted } = slowChange()
    const tab = openTab()
    await tab.start()
    jar.sent = []
    const first = expect(tab.replaceSessionWith(() => new Promise<never>(() => {}))).rejects.toThrow()
    const taken = tab.replaceSessionWith(change)
    const renewing = tab.renew()
    await vi.advanceTimersByTimeAsync(SIGN_IN_WAIT_MS)
    await first
    expect(isCommitted()).toBe(true)
    expect(jar.sent).toEqual([])
    expect(await renewing).toBe(false)
    expect(tab.get().status).toBe('signed_in')
    answer()
    expect(await taken).toBe(true)
    await vi.advanceTimersByTimeAsync(1000)
    expect(jar).toEqual({ cookie: 'changed', sent: [] })
  })

  it.runIf(name === 'with Web Locks')('of a page that did not wait for it is given up, so its refusal cannot clear the new cookie', async () => {
    const { jar, taken, answer } = await committed()
    vi.useFakeTimers()
    const loaded = openTab()
    const loading = loaded.start()
    await vi.advanceTimersByTimeAsync(PAGE_LOAD_WAIT_MS)
    expect(jar.sent).toEqual(['first'])
    answer()
    expect(await taken).toBe(true)
    await vi.advanceTimersByTimeAsync(1000)
    await loading
    expect(jar).toEqual({ cookie: 'changed', sent: ['first', 'changed'] })
    expect(loaded.accessToken()).toBe('changed')
  })

  it('a change whose access token is refused renews between two turns, not from within its own', async () => {
    const tab = openTab()
    await tab.start()
    service.calls = []
    let refused = false
    const taken = await tab.replaceSessionWith(async () => {
      if (refused) return service.startSession('changed')
      refused = true
      throw apiError(401, 'unauthorized')
    })
    expect(taken).toBe(true)
    expect(service.calls).toEqual(['refresh', 'changed'])
    expect(tab.accessToken()).toBe('changed')
  })

  it.runIf(name === 'with Web Locks')('that waits to try again after a 409 does so in a new turn, behind a change that came in between', async () => {
    vi.useFakeTimers()
    const { jar, change, answer, isCommitted } = slowChange()
    const [tab, other] = [openTab(400), openTab()]
    await tab.start()
    await other.start()
    jar.sent = []
    const { refresh } = service
    service.refresh = async () => {
      service.refresh = refresh
      await new Promise((resolve) => setTimeout(resolve, RENEWAL_TURN_MS - 200))
      throw apiError(409, 'refresh_conflict')
    }
    const renewing = tab.renew()
    await vi.advanceTimersByTimeAsync(0)
    const taken = other.replaceSessionWith(change)
    await vi.advanceTimersByTimeAsync(RENEWAL_TURN_MS + 500)
    expect(isCommitted()).toBe(true)
    // The change is not answered yet: the old cookie must not go out again.
    expect(jar.sent).toEqual([])
    answer()
    await vi.advanceTimersByTimeAsync(1000)
    expect(await taken).toBe(true)
    expect(await renewing).toBe(true)
    expect(jar).toEqual({ cookie: 'changed', sent: ['changed'] })
    expect(tab.get().status).toBe('signed_in')
  })

  it.runIf(name === 'with Web Locks')('gives up after a second 409, also in a new turn', async () => {
    vi.useFakeTimers()
    const tab = openTab(400)
    await tab.start()
    let sent = 0
    service.refresh = async () => {
      sent += 1
      await new Promise((resolve) => setTimeout(resolve, RENEWAL_TURN_MS - 200))
      throw apiError(409, 'refresh_conflict')
    }
    const renewing = tab.renew()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(await renewing).toBe(false)
    expect(sent).toBe(2)
    expect(tab.get().status).toBe('signed_in')
  })
})

describe.each(ORDERINGS)('a renewal that stalls, %s', (_name, order) => {
  beforeEach(order)

  /** Tabs with a session, the first of which has a renewal under way that nothing answers. */
  async function stalled() {
    const [tab, other] = [openTab(), openTab()]
    await Promise.all([tab.start(), other.start()])
    const refresh = service.refresh
    let sent = false
    service.refresh = () => {
      sent = true
      return new Promise<never>(() => {})
    }
    const renewing = tab.renew()
    await vi.waitFor(() => expect(sent).toBe(true))
    service.refresh = refresh
    service.calls = []
    return { tab, other, renewing }
  }

  it.each(['here', 'in another tab'])('is given up at a sign-out %s, which goes out at once', async (where) => {
    const { tab, other, renewing } = await stalled()
    const leaving = where === 'here' ? tab : other
    await leaving.logout()
    expect(service.calls).toEqual(['logout'])
    expect(leaving.get().signOutUnconfirmed ?? false).toBe(false)
    expect(await renewing).toBe(false)
  })

  it('is given up in the end: a signed-in tab tries again, and a page load offers to', async () => {
    vi.useFakeTimers()
    const tab = openTab()
    await tab.start()
    const { refresh } = service
    const signals: AbortSignal[] = []
    service.refresh = (signal?: AbortSignal) => {
      signals.push(signal!)
      return new Promise<never>(() => {})
    }
    const loaded = openTab()
    const loading = loaded.start()
    const renewing = tab.renew()
    await vi.advanceTimersByTimeAsync(REFRESH_TIMEOUT_MS)
    await loading
    expect(loaded.get().status).toBe('unavailable')
    expect(await renewing).toBe(false)
    expect(tab.get().status).toBe('signed_in')
    expect(signals.map((signal) => signal.aborted)).toEqual([true, true])
    service.refresh = refresh
    service.calls = []
    await vi.advanceTimersByTimeAsync(15_000)
    expect(service.calls).toEqual(['refresh'])
  })

  it('holds a sign-in up for a moment only', async () => {
    vi.useFakeTimers()
    const { tab } = await stalled()
    const entering = tab.signInWith(() => service.startSession('second'))
    await vi.advanceTimersByTimeAsync(RENEWAL_TURN_MS)
    await entering
    expect(tab.accessToken()).toBe('second')
  })

  it('does not hold up a page load', async () => {
    await stalled()
    const loaded = openTab()
    await loaded.start()
    expect(loaded.get().status).toBe('signed_in')
  })

  it('does not hold up a page load behind a sign-in that waits for it', async () => {
    vi.useFakeTimers()
    const { other } = await stalled()
    const entering = other.signInWith(() => service.startSession('second'))
    const loaded = openTab()
    const loading = loaded.start()
    await vi.advanceTimersByTimeAsync(PAGE_LOAD_WAIT_MS)
    await loading
    expect(loaded.get().status).toBe('signed_in')
    await entering
  })
})

describe.each(ORDERINGS)('a sign-in that stalls, %s', (_name, order) => {
  beforeEach(order)

  it('does not hold up a page load', async () => {
    vi.useFakeTimers()
    const [tab, loaded] = [openTab(), openTab()]
    void tab.signInWith(() => new Promise<never>(() => {})).catch(() => {})
    const loading = loaded.start()
    await vi.advanceTimersByTimeAsync(PAGE_LOAD_WAIT_MS)
    await loading
    expect(loaded.get().status).toBe('signed_in')
  })

  it('is given up when it takes too long', async () => {
    vi.useFakeTimers()
    const tab = openTab()
    let signal!: AbortSignal
    const refused = expect(tab.signInWith((given) => {
      signal = given
      return new Promise<never>(() => {})
    })).rejects.toThrow('took too long')
    await vi.advanceTimersByTimeAsync(CHANGE_TIMEOUT_MS)
    await refused
    expect(signal.aborted).toBe(true)
  })
})

describe.each(ORDERINGS)('a renewal the server is slow to answer, %s', (name, order) => {
  beforeEach(order)

  /** A service that rotates the cookie: a used one ends the session. `delayMs` holds back the answers, not the rotation. */
  function rotating() {
    const jar = { cookie: 0, valid: 0, sent: [] as number[], delayMs: 0 }
    service.refresh = async (signal?: AbortSignal) => {
      jar.sent.push(jar.cookie)
      const reused = jar.cookie !== jar.valid
      const next = jar.valid + 1
      if (!reused) jar.valid = next
      if (jar.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, jar.delayMs))
      // A call the browser has given up sets no cookie.
      if (signal?.aborted) throw offline()
      if (reused) {
        jar.cookie = -1
        throw apiError(401, 'invalid_refresh_token')
      }
      jar.cookie = next
      return sessionBody({ token: `token-${next}` })
    }
    return jar
  }

  it('is not given up: its answer brings the only cookie that still works', async () => {
    vi.useFakeTimers()
    const jar = rotating()
    const tab = openTab()
    await tab.start()
    jar.delayMs = 13_000
    const renewing = tab.renew()
    await vi.advanceTimersByTimeAsync(jar.delayMs)
    expect(await renewing).toBe(true)
    expect(jar).toMatchObject({ cookie: 2, sent: [0, 1] })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(tab.get().status).toBe('signed_in')
  })

  it('survives a password change that fails meanwhile', async () => {
    vi.useFakeTimers()
    const jar = rotating()
    const tab = openTab()
    await tab.start()
    jar.delayMs = 13_000
    const renewing = tab.renew()
    const refused = expect(tab.replaceSessionWith(async () => { throw apiError(400, 'invalid_current_password') })).rejects.toMatchObject({ status: 400 })
    await vi.advanceTimersByTimeAsync(jar.delayMs)
    await refused
    expect(await renewing).toBe(true)
    expect(tab.accessToken()).toBe('token-2')
  })

  // Without Web Locks a renewal in another tab may have been sent with the new cookie, so it is left alone.
  it.each(name === 'with Web Locks' ? ['here', 'in another tab'] : ['here'])('is given up once a password change %s has ended its session, so it cannot touch the new cookie', async (where) => {
    vi.useFakeTimers()
    const jar = rotating()
    const [tab, other] = [openTab(), openTab()]
    await tab.start()
    await other.start()
    jar.delayMs = 13_000
    const renewing = tab.renew()
    const taken = (where === 'here' ? tab : other).replaceSessionWith(async () => {
      jar.valid = jar.cookie = 10
      return sessionBody({ token: 'changed' })
    })
    await vi.advanceTimersByTimeAsync(RENEWAL_TURN_MS)
    expect(await taken).toBe(true)
    jar.delayMs = 0
    await vi.advanceTimersByTimeAsync(13_000)
    await renewing
    expect(jar.cookie).toBe(jar.valid)
    expect(jar.cookie).toBeGreaterThanOrEqual(10)
    expect(tab.accessToken()).toBe(where === 'here' ? 'changed' : 'token-11')
  })
})

describe.each(ORDERINGS)('without web storage, %s', (_name, order) => {
  beforeEach(order)

  beforeEach(() => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('refused') })
  })

  it('still tells the server, and says when it could not', async () => {
    const tab = openTab()
    await tab.start()
    service.fault = async () => { throw offline() }
    await tab.logout()
    expect(service.calls).toEqual(['refresh', 'logout'])
    expect(tab.get()).toMatchObject({ status: 'signed_out', signOutUnconfirmed: true })
  })

  it('never ends a session someone started since', async () => {
    const tab = openTab()
    await tab.start()
    let answer = () => {}
    const gate = new Promise<void>((resolve) => { answer = resolve })
    const change = tab.replaceSessionWith(async () => {
      await gate
      return service.startSession('changed')
    })
    vi.useFakeTimers()
    const leaving = tab.logout()
    await vi.advanceTimersByTimeAsync(SIGN_OUT_TIMEOUT_MS)
    await leaving
    // Waiting its turn behind the change, and before the sign-out that the change's answer brings.
    const entering = tab.signInWith(() => service.startSession('second'))
    answer()
    expect(await change).toBe(false)
    await entering
    expect(service.cookie).toBe('second')
    expect(tab.accessToken()).toBe('second')
  })
})

describe.each(ORDERINGS)('requests that take turns, %s', (_name, order) => {
  beforeEach(order)
  const wait = { waitMs: 1000 }

  it('run one after another, also after one that failed', async () => {
    const inTurn = createTurns('test')
    const done: string[] = []
    let finish = () => {}
    const first = inTurn(() => new Promise<void>((_resolve, reject) => { finish = () => { done.push('first'); reject(offline()) } }), { ...wait, late: 'throw' })
    const second = inTurn(async () => void done.push('second'), { ...wait, late: 'throw' })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(done).toEqual([])
    finish()
    await expect(first).rejects.toThrow()
    await second
    expect(done).toEqual(['first', 'second'])
  })

  it('stop waiting when the time is up: they go ahead or fail, as asked, and hold nobody else back', async () => {
    vi.useFakeTimers()
    const inTurn = createTurns('test')
    let finish = () => {}
    const slow = inTurn(() => new Promise<void>((resolve) => { finish = resolve }), { ...wait, late: 'throw' })
    const sent = vi.fn(async () => 'sent')
    const refused = expect(inTurn(sent, { ...wait, late: 'throw' })).rejects.toBeInstanceOf(TurnTimeoutError)
    const ahead = inTurn(async () => 'ahead', { ...wait, late: 'run' })
    await vi.advanceTimersByTimeAsync(wait.waitMs)
    await refused
    expect(sent).not.toHaveBeenCalled()
    expect(await ahead).toBe('ahead')
    finish()
    await slow
    expect(await inTurn(sent, { ...wait, late: 'throw' })).toBe('sent')
  })
})

describe('with Web Locks', () => {
  beforeEach(useLocks)

  it('tabs that load at once do not wait for each other', async () => {
    let sent = 0
    let answer = () => {}
    const all = new Promise<void>((resolve) => { answer = resolve })
    service.refresh = async () => {
      sent += 1
      await all
      return sessionBody()
    }
    const tabs = [openTab(), openTab(), openTab(), openTab()]
    const loading = tabs.map((tab) => tab.start())
    await vi.waitFor(() => expect(sent).toBe(4))
    answer()
    await Promise.all(loading)
    for (const tab of tabs) expect(tab.get().status).toBe('signed_in')
  })

  it('a sign-in waits for a sign-out that another tab is finishing', async () => {
    const [tab, other] = [openTab(), openTab()]
    await Promise.all([tab.start(), other.start()])
    let finish = () => {}
    const answered = new Promise<void>((resolve) => { finish = resolve })
    const logout = service.logout
    service.logout = async () => {
      await answered
      await logout()
    }
    service.calls = []
    const leaving = tab.logout()
    const entering = other.signInWith(() => service.startSession('second'))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(service.calls).toEqual([])
    finish()
    await Promise.all([leaving, entering])
    expect(service.calls.slice(0, 2)).toEqual(['logout', 'second'])
    expect(service.cookie).toBe('second')
  })
})
