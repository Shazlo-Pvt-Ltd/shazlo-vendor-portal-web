/* eslint-disable no-restricted-globals -- The one exception to "no web storage" in the running app: a
   flag that says a sign-out is still owed to the server. It holds no token, name or address. */

// What makes a sign-out hold when the server could not be told. The refresh cookie is HttpOnly, so only
// the server can remove it: until it has, the flag keeps every tab, and the next page load, from
// restoring the session (store.ts). The turns keep a sign-out that is being finished, or a renewal that
// is refused, from meeting a new sign-in or password change, whose cookie it would take away.

export const SIGN_OUT_PENDING_KEY = 'shazlo-vendor-sign-out-pending'

/** False when the browser refuses storage: the sign-out then holds only while this page is open. */
export function markSignOutPending(): boolean {
  try {
    // Its own value each time, so a tab can tell this sign-out from one that is already settled.
    localStorage.setItem(SIGN_OUT_PENDING_KEY, `${Date.now()}.${Math.random()}`)
    return true
  } catch {
    return false
  }
}

/** The sign-out still owed, or null. */
export function pendingSignOut(): string | null {
  try {
    return localStorage.getItem(SIGN_OUT_PENDING_KEY)
  } catch {
    return null
  }
}

export function clearSignOutPending(): void {
  try {
    localStorage.removeItem(SIGN_OUT_PENDING_KEY)
  } catch {
    // Storage is refused: nothing was kept.
  }
}

/** Another request that changes the session's cookie was still running when the wait ended. */
export class TurnTimeoutError extends Error {
  constructor() {
    super('Another session request is still running.')
    this.name = 'TurnTimeoutError'
  }
}

export interface TurnOptions {
  /** How long to wait for the one before, in milliseconds. */
  waitMs: number
  /** What to do when the wait ends: go ahead all the same, or throw {@link TurnTimeoutError}. */
  late: 'run' | 'throw'
  /** Runs side by side with other `shared` requests; only with Web Locks, which order the tabs. */
  shared?: boolean
  /** Ends the turn after this long, in milliseconds, though the request goes on; without it the turn lasts as long as the request. */
  holdMs?: number
}
/** `over` says the request runs outside its turn: the wait or the hold ran out, and others may go meanwhile. */
export interface Turn {
  over: boolean
}
export type InTurn = <T>(run: (turn: Turn) => Promise<T>, options: TurnOptions) => Promise<T>

const webLocks = (): LockManager | undefined => (globalThis.navigator as { locks?: LockManager } | undefined)?.locks

/** Whether a turn holds off the other tabs too, or, without Web Locks, only this page. */
export const turnsCoverTabs = (): boolean => webLocks() !== undefined

/**
 * Runs one request at a time, in the order they were asked for: across the browser's tabs where it has
 * Web Locks, otherwise within this page.
 */
export function createTurns(name: string): InTurn {
  /** Without Web Locks: settles when the last turn asked for has ended; null when none is left. */
  let last: Promise<void> | null = null

  /** Resolves to the function that ends the turn, or null when the wait ran out. */
  const acquire = (waitMs: number, shared: boolean): Promise<(() => void) | null> => {
    const locks = webLocks()
    return new Promise((resolve) => {
      if (locks) {
        const waiting = new AbortController()
        const timer = setTimeout(() => waiting.abort(), waitMs)
        const held = () =>
          new Promise<void>((release) => {
            clearTimeout(timer)
            resolve(release)
          })
        locks.request(name, { mode: shared ? 'shared' : 'exclusive', signal: waiting.signal }, held).catch(() => {
          clearTimeout(timer)
          resolve(null)
        })
        return
      }
      const before = last
      let release = () => {}
      const held = new Promise<void>((done) => {
        release = done
      })
      const ended = before ? before.then(() => held) : held
      last = ended
      void ended.then(() => {
        if (last === ended) last = null
      })
      // Nobody to wait for, so no timer: after a computer's sleep it could go off before the turn is given.
      if (before === null) {
        resolve(release)
        return
      }
      const timer = setTimeout(() => {
        release()
        resolve(null)
      }, waitMs)
      void before.then(() => {
        clearTimeout(timer)
        resolve(release)
      })
    })
  }

  return async (run, { waitMs, late, shared = false, holdMs }) => {
    const release = await acquire(waitMs, shared)
    if (release === null && late === 'throw') throw new TurnTimeoutError()
    const turn = { over: release === null }
    const held =
      holdMs === undefined
        ? undefined
        : setTimeout(() => {
            turn.over = true
            release?.()
          }, holdMs)
    try {
      return await run(turn)
    } finally {
      clearTimeout(held)
      release?.()
    }
  }
}
