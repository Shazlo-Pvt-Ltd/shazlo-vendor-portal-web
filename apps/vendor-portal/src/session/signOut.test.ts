import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NetworkError } from '../api/errors'
import { SIGN_OUT_PENDING_KEY } from './signOut'
import { SIGN_OUT_TIMEOUT_MS } from './store'
import { apiError, fakeChannels, makeStore, sessionBody } from './testing'

const offline = () => new NetworkError('network')
const pending = () => localStorage.getItem(SIGN_OUT_PENDING_KEY) !== null

/** The browser's refresh cookie and the service behind it, shared by the tabs and page loads of a test. */
function fakeService() {
  const service = {
    /** The session the cookie belongs to; null when there is none. */
    cookie: 'first' as string | null,
    /** What a sign-out meets instead of the service, if anything. */
    fault: null as (() => Promise<never>) | null,
    calls: [] as string[],
    refresh: async () => {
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
function openTab() {
  const { store } = makeStore({ refresh: () => service.refresh(), logout: () => service.logout(), channel: channels() })
  stores.push(store)
  return store
}

beforeEach(() => {
  service = fakeService()
  channels = fakeChannels()
})
afterEach(() => {
  for (const store of stores.splice(0)) store.close()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('a sign-out the server did not confirm', () => {
  it('survives a reload: no session is restored, and the sign-out is finished once the server answers', async () => {
    const tab = openTab()
    await tab.start()
    service.fault = async () => { throw offline() }
    await tab.logout()
    expect(tab.getSnapshot()).toMatchObject({ status: 'signedOut', signOutUnconfirmed: true })

    service.calls = []
    const reloaded = openTab()
    await reloaded.start()
    expect(service.calls).toEqual(['logout'])
    expect(reloaded.getSnapshot()).toMatchObject({ status: 'signedOut', signOutUnconfirmed: true })
    expect(reloaded.getAccessToken()).toBeNull()

    service.fault = null
    service.calls = []
    const later = openTab()
    await later.start()
    expect(service.calls).toEqual(['logout'])
    expect(later.getSnapshot().status).toBe('signedOut')
    expect(later.getSnapshot().signOutUnconfirmed ?? false).toBe(false)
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
    expect(tab.getSnapshot().signOutUnconfirmed).toBe(true)
  })

  it('is not owed after the service’s own 503, which clears the cookie', async () => {
    const tab = openTab()
    await tab.start()
    service.fault = async () => { throw apiError(503, 'service_unavailable') }
    await tab.logout()
    expect(pending()).toBe(false)
    expect(tab.getSnapshot().signOutUnconfirmed ?? false).toBe(false)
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
    expect(tab.getSnapshot().status).toBe('signedOut')
  })

  it('ends a tab that missed it, instead of renewing its session', async () => {
    const tab = openTab()
    const { store: missed } = makeStore({ refresh: () => service.refresh(), logout: () => service.logout(), channel: fakeChannels()() })
    stores.push(missed)
    await Promise.all([tab.start(), missed.start()])
    service.fault = async () => { throw offline() }
    await tab.logout()
    expect(missed.getSnapshot().status).toBe('signedIn')
    expect(await missed.renew()).toBe(false)
    expect(missed.getSnapshot().status).toBe('signedOut')
    expect(missed.getAccessToken()).toBeNull()
  })
})

describe('a sign-out the server is slow to answer', () => {
  it('ends the session here and in the other tabs at once, and gives up waiting after a few seconds', async () => {
    vi.useFakeTimers()
    const [tab, other] = [openTab(), openTab()]
    await Promise.all([tab.start(), other.start()])
    service.fault = () => new Promise<never>(() => {})
    const leaving = tab.logout()
    for (const store of [tab, other]) {
      expect(store.getSnapshot().status).toBe('signedOut')
      expect(store.getAccessToken()).toBeNull()
    }
    // Remembered before the answer, so closing the page now does not lose it.
    expect(pending()).toBe(true)
    await vi.advanceTimersByTimeAsync(SIGN_OUT_TIMEOUT_MS)
    await leaving
    expect(tab.getSnapshot()).toMatchObject({ status: 'signedOut', signOutUnconfirmed: true })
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
    expect(slow.getSnapshot().status).toBe('signedIn')
  })
})

describe('a sign-in after a sign-out that is still owed', () => {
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
    expect(tab.getSnapshot().signOutUnconfirmed ?? false).toBe(false)
    const reloaded = openTab()
    await reloaded.start()
    expect(service.calls).not.toContain('logout')
    expect(reloaded.getAccessToken()).toBe('second')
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
    await vi.waitFor(() => expect(tab.getAccessToken()).toBe('second'))
    expect(localStorage.getItem(SIGN_OUT_PENDING_KEY)).toBe(stale)
    expect(service.calls).not.toContain('logout')
  })
})

describe('a password change that answers late', () => {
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
    expect(tab.getAccessToken()).toBe('changed')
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
      expect(store.getSnapshot().status).toBe('signedOut')
      expect(store.getAccessToken()).toBeNull()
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
    expect(tab.getSnapshot().status).toBe('signedOut')
  })

  it('still signs in when the old session was refused meanwhile, because the change ends it', async () => {
    const tab = openTab()
    await tab.start()
    const { answer, taken } = changing(tab)
    service.cookie = null
    await tab.renew()
    expect(tab.getSnapshot().status).toBe('signedOut')
    answer()
    expect(await taken).toBe(true)
    expect(tab.getAccessToken()).toBe('changed')
  })
})

describe('without web storage', () => {
  beforeEach(() => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('refused') })
  })

  it('still tells the server, and says when it could not', async () => {
    const tab = openTab()
    await tab.start()
    service.fault = async () => { throw offline() }
    await tab.logout()
    expect(service.calls).toEqual(['refresh', 'logout'])
    expect(tab.getSnapshot()).toMatchObject({ status: 'signedOut', signOutUnconfirmed: true })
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
    expect(tab.getAccessToken()).toBe('second')
  })
})
