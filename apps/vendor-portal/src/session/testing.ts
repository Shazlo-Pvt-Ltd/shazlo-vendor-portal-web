import { ApiError } from '../api/errors'
import type { components } from '../api/schema'
import { SessionStore, type SessionDeps } from './store'

type SessionResponse = components['schemas']['SessionResponse']

export function sessionBody(
  overrides: { role?: string; status?: string; token?: string; expires_in?: number; email?: string; vendorName?: string } = {},
): SessionResponse {
  return {
    access_token: overrides.token ?? 'token-1',
    expires_in: overrides.expires_in ?? 900,
    token_type: 'Bearer',
    user: { id: 'u1', email: overrides.email ?? 'owner@brand.test', role: overrides.role ?? 'owner', last_login_at: null },
    vendor: { id: 'v1', name: overrides.vendorName ?? 'Brand', slug: 'brand', status: overrides.status ?? 'approved' },
  } as SessionResponse
}

export function apiError(status: number, code: string): ApiError {
  return new ApiError({ status, code, message: code })
}

/** An in-memory stand-in for the BroadcastChannel; `peers` receive what one sends. */
export function fakeChannels() {
  const members: Array<{ onmessage: ((e: MessageEvent) => void) | null }> = []
  return () => {
    const me: { onmessage: ((e: MessageEvent) => void) | null; postMessage: (data: unknown) => void; close: () => void } = {
      onmessage: null,
      postMessage: (data) => {
        for (const other of members) if (other !== me) other.onmessage?.({ data } as MessageEvent)
      },
      close: () => {
        members.splice(members.indexOf(me), 1)
      },
    }
    members.push(me)
    return me
  }
}

/** An in-memory stand-in for Web Locks, which jsdom lacks: granted in the order asked, shared by every tab of a test. */
export function fakeLocks(): Pick<LockManager, 'request'> {
  type Entry = { shared: boolean; grant: () => Promise<unknown> }
  const queues = new Map<string, { held: Entry[]; waiting: Entry[] }>()
  const request = (name: string, { mode, signal }: { mode?: LockMode; signal: AbortSignal }, held: () => Promise<unknown>) => {
    const queue = queues.get(name) ?? { held: [], waiting: [] }
    queues.set(name, queue)
    const next = () => {
      const first = queue.waiting[0]
      if (!first || !(queue.held.length === 0 || (first.shared && queue.held.every((entry) => entry.shared)))) return
      queue.waiting.shift()
      queue.held.push(first)
      void first.grant().catch(() => {}).then(() => {
        queue.held.splice(queue.held.indexOf(first), 1)
        next()
      })
      next()
    }
    return new Promise((resolve, reject) => {
      const entry: Entry = { shared: mode === 'shared', grant: async () => {
        const done = held()
        resolve(done)
        await done
      } }
      queue.waiting.push(entry)
      // Like the browser's: the signal ends the wait, not a lock already given.
      signal.addEventListener('abort', () => {
        const at = queue.waiting.indexOf(entry)
        if (at === -1) return
        queue.waiting.splice(at, 1)
        reject(new DOMException('The request was aborted.', 'AbortError'))
        next()
      }, { once: true })
      void Promise.resolve().then(next)
    })
  }
  return { request: request as unknown as LockManager['request'] }
}

export function makeStore(overrides: Partial<SessionDeps> = {}) {
  const deps: SessionDeps = {
    refresh: async () => sessionBody(),
    logout: async () => {},
    onCleared: () => {},
    conflictWaitMs: 0,
    ...overrides,
  }
  return { store: new SessionStore(deps), deps }
}
