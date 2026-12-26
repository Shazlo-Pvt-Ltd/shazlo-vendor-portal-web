import type { components } from '../api/schema'
import { ApiError, NetworkError } from '../api/errors'
import { clearSensitiveState } from '../security/sensitiveState'
import { clearDrafts } from './drafts'
import { clearSignOutPending, createTurns, markSignOutPending, pendingSignOut, TurnTimeoutError, turnsCoverTabs, type Turn } from './signOut'

type SessionResponse = components['schemas']['SessionResponse']

export type Role = 'owner' | 'staff'

/** What the session is doing. `unavailable` means the server could not be reached, not "signed out". */
export type SessionStatus = 'loading' | 'signedIn' | 'signedOut' | 'blocked' | 'unavailable'

export interface SessionState {
  status: SessionStatus
  user: SessionResponse['user'] | null
  vendor: SessionResponse['vendor'] | null
  /** `owner` or `staff`. Anything unrecognised counts as `staff`, the least privilege. */
  role: Role | null
  /** True when a signed-in session ended on its own (refresh failed), not by the user's choice. */
  expired: boolean
  /** True when the user signed out (in this tab or another): do not send them "back" after login. */
  signedOutByUser: boolean
  /** True when the server could not be told about the sign-out: the login page says so, and the next load tries again. */
  signOutUnconfirmed: boolean
  /** True after a sign-in on this page; false when a page load (or another tab) brought the session. */
  signedInHere: boolean
}

export interface SessionDeps {
  /** `POST /v1/auth/refresh`: the new session. Throws `ApiError` or `NetworkError`. */
  /**
   * `keepalive` is set while this tab holds no session (a page load): a reload then must not drop the
   * answer, because the server has replaced the cookie by then and the next page would send the used
   * one. Never otherwise: a browser does not cancel a keepalive request, so the late answer of a
   * renewal given up here would still replace the next session's cookie.
   */
  refresh: (signal: AbortSignal, keepalive: boolean) => Promise<SessionResponse>
  /** `POST /v1/auth/logout`. The local session has already ended; a failure is remembered and tried again. */
  logout: (signal: AbortSignal) => Promise<void>
  /** Called when the session ends, to drop every cached answer of the previous user. */
  onCleared: () => void
  /** Tabs of the same browser; defaults to a `BroadcastChannel` when there is one. */
  channel?: Pick<BroadcastChannel, 'postMessage' | 'close'> & {
    onmessage: ((event: MessageEvent) => void) | null
  }
  /** Fraction of `expires_in` after which the token is renewed. */
  renewAt?: number
  /** How long to wait before retrying a `409 refresh_conflict`, in milliseconds. */
  conflictWaitMs?: number
}

const SIGNED_OUT: SessionState = {
  status: 'signedOut',
  user: null,
  vendor: null,
  role: null,
  expired: false,
  signedOutByUser: false,
  signOutUnconfirmed: false,
  signedInHere: false,
}
const LOADING: SessionState = { ...SIGNED_OUT, status: 'loading' }

export const SESSION_CHANNEL = 'shazlo-vendor-session'

/** How long a sign-out waits for the server, and for a session request under way before it. */
export const SIGN_OUT_TIMEOUT_MS = 5000
/** How long a sign-in, a password change or a renewal waits for the requests before it, here or in another tab. The first two then go ahead; a renewal is put off. */
export const SIGN_IN_WAIT_MS = 3 * SIGN_OUT_TIMEOUT_MS
/** How long a renewal in a tab without a session (a page load) waits: it has none to lose, and someone is looking at the page. */
export const PAGE_LOAD_WAIT_MS = 2000
/** How long a password change may take. Shorter than the others wait, so the next in turn does not go ahead of its answer. */
export const CHANGE_TIMEOUT_MS = 12_000
/**
 * How long a renewal keeps the others waiting. It is not given up then: the server may have replaced the
 * cookie already, and without the answer the next renewal would send the used one, which ends the session.
 */
export const RENEWAL_TURN_MS = 2000

function roleOf(role: string): Role {
  return role === 'owner' ? 'owner' : 'staff'
}

/** The session body, checked: refresh is untyped in the OpenAPI file, so do not trust it blindly. */
export function isSessionResponse(value: unknown): value is SessionResponse {
  if (typeof value !== 'object' || value === null) return false
  const v = value as Partial<SessionResponse>
  return (
    typeof v.access_token === 'string' &&
    typeof v.expires_in === 'number' &&
    typeof v.user === 'object' &&
    v.user !== null &&
    typeof v.vendor === 'object' &&
    v.vendor !== null
  )
}

/**
 * The vendor's session (ADR 0009): a 15-minute access token kept in memory only, and a refresh
 * cookie the browser holds. Web storage holds one flag and nothing else: that a sign-out still has to
 * reach the server (signOut.ts). While it is set no session is restored. Only the words `login` and
 * `logout` travel between tabs, never a token.
 */
export class SessionStore {
  private state: SessionState = LOADING
  private token: string | null = null
  private listeners = new Set<() => void>()
  private renewTimer: ReturnType<typeof setTimeout> | undefined
  private inFlight: { promise: Promise<boolean>; endings: number } | undefined
  private started: Promise<void> | undefined
  private closed = true
  /**
   * Bumped whenever the session ends (sign-out here or in another tab, a refused refresh, a blocked
   * vendor) or a sign-in here starts a new one: a renewal under way must not sign the tab back in, or
   * replace the new session, when it answers.
   */
  private endings = 0
  /** Aborted by a sign-out only, here or in another tab, and then replaced: a password change must not undo one, or hold it up. */
  private untilSignOut = new AbortController()
  /** The renewal under way, if any: a sign-out gives it up, and so does a new session if its turn is over. */
  private renewal: { call: AbortController; turn: Turn } | undefined
  /** Whether someone signed in, here or in another tab, since the last sign-out. */
  private signedInSince = false
  /**
   * The pending sign-out that another tab's sign-in settled. Storage can show a cleared flag a moment
   * longer in this tab, and acting on it would end the new session.
   */
  private settled: string | null = null
  private readonly inTurn = createTurns(SESSION_CHANNEL)
  /**
   * Whose session this tab last had. It outlives a session that ran out (whose drafts are kept for the
   * next sign-in), so a sign-in by someone else can drop them; a sign-out forgets it.
   */
  private lastIdentity: { userId: string; vendorId: string; role: Role } | null = null

  private channel: SessionDeps['channel'] | undefined

  constructor(private readonly deps: SessionDeps) {}

  /** Starts listening to the other tabs. Safe to call again after {@link close} (StrictMode does). */
  private open(): void {
    this.closed = false
    if (this.channel) return
    const channel =
      this.deps.channel ?? (typeof BroadcastChannel === 'undefined' ? undefined : new BroadcastChannel(SESSION_CHANNEL))
    if (channel) {
      this.channel = channel
      channel.onmessage = (event) => this.onTabMessage(event.data)
    }
  }

  // --- reading ---------------------------------------------------------------------------------

  getSnapshot = (): SessionState => this.state

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  getAccessToken = (): string | null => this.token

  /** The user, vendor and role the current token is for; null when signed out. */
  getOwner = (): string | null => {
    if (this.token === null || this.lastIdentity === null) return null
    const { userId, vendorId, role } = this.lastIdentity
    return `${userId}:${vendorId}:${role}`
  }

  // --- starting and ending ---------------------------------------------------------------------

  /** Restores the session after a page load. Calling it again returns the same attempt. */
  start(): Promise<void> {
    this.open()
    // Started again after close() (a hot reload runs AuthProvider's effect again): the session is still
    // shown but close() dropped its token, and a 401 renews only while one is held. Get a new one.
    if (this.started && this.state.status === 'signedIn' && this.token === null) this.started = this.restore()
    this.started ??= this.restore()
    return this.started
  }

  private async restore(): Promise<void> {
    await this.renew()
  }

  /** Retry after `unavailable`. */
  retry(): Promise<void> {
    this.set({ ...LOADING })
    this.started = this.restore()
    return this.started
  }

  /**
   * Takes a session a login or change-password call returned; the calls go through {@link signInWith} and
   * {@link replaceSessionWith}. It also starts the store when nothing has yet (the app
   * starts it through AuthProvider), so renewal, sign-out and the other tabs always work; a later
   * `start()` then keeps this session instead of refreshing it.
   */
  signIn(session: SessionResponse): void {
    this.open()
    this.started ??= Promise.resolve()
    // A renewal from before (another tab's sign-in started one) belongs to no session now.
    this.endings += 1
    this.signedInSince = true
    this.giveUpOldRenewal()
    // Only once there is a new session: a login that fails leaves the old sign-out owed.
    clearSignOutPending()
    this.adopt(session, true)
    this.channel?.postMessage({ type: 'login' })
  }

  /** The vendor is rejected or suspended: no session, and a page that says why instead of a loop. */
  markBlocked(): void {
    this.endings += 1
    this.lastIdentity = null
    this.clearToken()
    clearDrafts()
    clearSensitiveState()
    this.set({ ...SIGNED_OUT, status: 'blocked' })
    this.deps.onCleared()
  }

  /**
   * Runs a sign-in call and takes its session. It waits for a sign-out that is still being finished, so
   * that one cannot take the new session's cookie away.
   */
  signInWith<T extends SessionResponse>(request: () => Promise<T>): Promise<T> {
    const run = async () => {
      const session = await request()
      this.signIn(session)
      return session
    }
    return this.inTurn(run, { waitMs: SIGN_IN_WAIT_MS, late: 'run' })
  }

  /**
   * Runs a password change, which ends every session and starts a new one, and takes that one. False
   * when the user signed out meanwhile, here or in another tab: the call is given up, and the server is
   * asked to end the session it may have started, unless someone has signed in since. `request` must pass
   * the signal on (a call the browser has given up sets no cookie) and must not renew the session on a
   * `401`: that would wait for the turn this call holds. It is done here, between two turns.
   */
  async replaceSessionWith(request: (signal: AbortSignal) => Promise<SessionResponse>): Promise<boolean> {
    const signedOut = this.untilSignOut.signal
    try {
      return await this.replaceOnce(request, signedOut)
    } catch (error) {
      if (!(error instanceof ApiError && error.status === 401) || this.token === null) throw error
      const renewed = await this.renew()
      if (signedOut.aborted) return false
      if (!renewed) throw error
      return await this.replaceOnce(request, signedOut)
    }
  }

  private async replaceOnce(request: (signal: AbortSignal) => Promise<SessionResponse>, signedOut: AbortSignal): Promise<boolean> {
    let owed: { marked: boolean } | undefined
    const run = async () => {
      // Signed out while it waited its turn: it is not sent at all.
      if (signedOut.aborted) return false
      const session = await this.untilGivenUp((signal) => {
        const answer = request(signal)
        // Answered all the same after a sign-out: the cookie the browser now holds is the ended session's,
        // whoever is signed in here, so that session ends too rather than come back with the next renewal.
        void answer.then(() => {
          if (signal.aborted && signedOut.aborted) void this.logout()
        }, () => {})
        return answer
      }, signedOut, CHANGE_TIMEOUT_MS)
      if (!signedOut.aborted) {
        this.signIn(session as SessionResponse)
        return true
      }
      if (!this.signedInSince) owed = { marked: markSignOutPending() }
      return false
    }
    const taken = await this.inTurn(run, { waitMs: SIGN_IN_WAIT_MS, late: 'run' })
    if (owed) await this.confirmSignOut(owed.marked)
    return taken
  }

  /** The answer to `request`, or undefined at once when `givenUp` is aborted. Throws when it takes longer than `limitMs`, if given. */
  private async untilGivenUp<T>(request: (signal: AbortSignal) => Promise<T>, givenUp: AbortSignal, limitMs?: number): Promise<T | undefined> {
    const call = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    let giveUp = () => {}
    const ended = new Promise<undefined>((resolve, reject) => {
      giveUp = () => {
        // Settled before the abort, whose own error must not win.
        resolve(undefined)
        call.abort()
      }
      givenUp.addEventListener('abort', giveUp, { once: true })
      if (limitMs === undefined) return
      timer = setTimeout(() => {
        reject(new NetworkError('timeout'))
        call.abort()
      }, limitMs)
    })
    try {
      return await Promise.race([request(call.signal), ended])
    } finally {
      clearTimeout(timer)
      givenUp.removeEventListener('abort', giveUp)
    }
  }

  /** A sign-out, here or in another tab: gives up a password change or a renewal under way. */
  private noteSignOut(): void {
    this.untilSignOut.abort()
    this.untilSignOut = new AbortController()
    this.renewal?.call.abort()
  }

  /**
   * A new session, here or in another tab: a renewal whose turn was over before it carries the old cookie,
   * and its answer would replace or clear the new one. One still in its turn may have been sent after it.
   * Without Web Locks a turn says nothing about another tab: one from before is then far likelier than one
   * sent in the moment before the tab's message.
   */
  private giveUpOldRenewal(inOtherTab = false): void {
    const { renewal } = this
    if (renewal && (renewal.turn.over || (inOtherTab && !turnsCoverTabs()))) renewal.call.abort()
  }

  /**
   * The user's own sign-out: every tab of this browser ends its session at once. The promise settles
   * when the server has answered, or did not in time; until it confirms, no session is restored here.
   */
  async logout(): Promise<void> {
    this.signedInSince = false
    // Before the request, so closing the page while it runs does not lose it.
    const marked = markSignOutPending()
    this.noteSignOut()
    this.end({ expired: false, byUser: true })
    this.channel?.postMessage({ type: 'logout' })
    await this.confirmSignOut(marked)
  }

  /** Tells the server about a sign-out it still has to hear of, and says so on the sign-in page if it could not be told. */
  private async confirmSignOut(marked: boolean): Promise<void> {
    if ((await this.finishSignOut(marked)) === 'failed' && this.state.status === 'signedOut') this.set({ ...this.state, signOutUnconfirmed: true })
  }

  /**
   * `POST /v1/auth/logout`, in turn with every request that starts a session, so it can only ever end
   * the one that was signed out. `none`: it is no longer owed, because another tab finished it or
   * someone signed in since. `marked` is false when the browser keeps no flag to go by.
   */
  private async finishSignOut(marked = true): Promise<'done' | 'none' | 'failed'> {
    const send = async () => {
      if (marked ? !this.owesSignOut() : this.signedInSince) return 'none'
      if (!(await this.sendLogout())) return 'failed'
      clearSignOutPending()
      return 'done'
    }
    try {
      return await this.inTurn(send, { waitMs: SIGN_OUT_TIMEOUT_MS, late: 'throw' })
    } catch {
      return 'failed'
    }
  }

  private owesSignOut(): boolean {
    const pending = pendingSignOut()
    return pending !== null && pending !== this.settled
  }

  /** True when the refresh cookie is gone: a 204, or the service's own 503, which clears it too. */
  private async sendLogout(): Promise<boolean> {
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort()
        reject(new Error('The sign-out took too long.'))
      }, SIGN_OUT_TIMEOUT_MS)
    })
    try {
      await Promise.race([this.deps.logout(controller.signal), late])
      return true
    } catch (error) {
      return error instanceof ApiError && error.status === 503 && error.code === 'service_unavailable'
    } finally {
      clearTimeout(timer)
    }
  }

  /** Stops timers and listeners; for unmounting. */
  close(): void {
    this.closed = true
    this.clearToken()
    if (this.channel) {
      this.channel.onmessage = null
      this.channel.close()
      this.channel = undefined
    }
  }

  // --- renewal ---------------------------------------------------------------------------------

  /**
   * Gets a new access token. Every caller while one is under way gets that one's answer (ten
   * requests that find the token expired cause one refresh). Resolves true when there is a session
   * of the same seller: false when there is none, and also when the renewal brought someone else's
   * (the new session is taken, but a request made for the previous one must not be sent again). A
   * sign-in or a password change here that got in first counts as the renewal.
   */
  renew = (): Promise<boolean> => {
    const endings = this.endings
    if (this.inFlight && this.inFlight.endings === endings) return this.inFlight.promise
    // One that started before the session ended will throw its answer away (another tab may sign in
    // right after signing out): queue a fresh one behind it, so two refreshes never race for the cookie.
    // It belongs to the session as it is now: if that ends too while it waits, it is not sent at all.
    const before = this.inFlight?.promise
    const owner = this.getOwner()
    const promise: Promise<boolean> = (before ? before.then(() => this.doRenew(endings, owner)) : this.doRenew(endings, owner)).finally(() => {
      if (this.inFlight?.promise === promise) this.inFlight = undefined
    })
    this.inFlight = { promise, endings }
    return promise
  }

  private async doRenew(endings: number, owner: string | null): Promise<boolean> {
    const hadSession = this.state.status === 'signedIn'
    const stale = () => this.closed || endings !== this.endings
    // Not needed any more: whether a newer session of the same owner is held, so the caller can go on with that.
    const replaced = () => owner !== null && this.getOwner() === owner
    if (stale()) return replaced()
    if (this.owesSignOut()) {
      const outcome = await this.finishSignOut()
      if (stale()) return replaced()
      if (outcome !== 'none') {
        this.end({ expired: false, byUser: true, unconfirmed: outcome === 'failed' })
        return false
      }
    }
    try {
      const session = await this.refreshInTurn(stale)
      // Signed out (here or in another tab) or blocked while the refresh ran: its answer belongs to nobody.
      if (session === undefined || stale()) return replaced()
      // Someone else's session (another user, vendor or role): the caller's request was built for the
      // previous one, and resending it with this token would write it into the wrong account.
      return !this.adopt(session)
    } catch (error) {
      if (stale()) return replaced()
      if (error instanceof ApiError && error.code === 'vendor_not_allowed') {
        this.markBlocked()
      } else if (error instanceof ApiError && error.status === 401) {
        this.end({ expired: hadSession })
      } else if (error instanceof NetworkError || error instanceof ApiError || error instanceof TurnTimeoutError) {
        // The server is unreachable or failing, or the renewal could not get its turn: the session may still be good, so do not sign out.
        if (this.state.status === 'loading') this.set({ ...this.state, status: 'unavailable' })
        else this.scheduleRenewal(15)
      } else {
        this.end({ expired: hadSession })
      }
      return false
    }
  }

  /**
   * The refresh, in turn with the calls that start or end a session: one sent with the old cookie just
   * after a password change would be refused, and the refusal clears the cookie, which is the new
   * session's by then. Renewals in several tabs do not wait for each other, and nothing waits longer than
   * {@link RENEWAL_TURN_MS} for one. When its own wait runs out it is not sent (it throws), except by a
   * tab without a session, which goes ahead. A new session in another tab gives up one that is out of
   * turn, and it is then sent again. Undefined when the session ended or a newer one started here meanwhile.
   */
  private async refreshInTurn(stale: () => boolean): Promise<SessionResponse | undefined> {
    const conflict = { retryNextTurn: false }
    const run = async (turn: Turn) => {
      if (stale()) return undefined
      const call = new AbortController()
      this.renewal = { call, turn }
      return this.untilGivenUp((signal) => this.refreshWithConflictRetry(signal, turn, conflict), call.signal)
    }
    while (!stale()) {
      const wait = this.token === null ? { waitMs: PAGE_LOAD_WAIT_MS, late: 'run' as const } : { waitMs: SIGN_IN_WAIT_MS, late: 'throw' as const }
      const session = await this.inTurn(run, { ...wait, shared: true, holdMs: RENEWAL_TURN_MS })
      if (session !== undefined) return session
    }
    return undefined
  }

  /**
   * `409 refresh_conflict`: another tab used the token a moment ago; its new cookie works. Tried once more,
   * but not out of turn, where a password change may be replacing the cookie: then it asks for the next
   * turn (undefined).
   */
  private async refreshWithConflictRetry(signal: AbortSignal, turn: Turn, conflict: { retryNextTurn: boolean }): Promise<SessionResponse | undefined> {
    try {
      return await this.deps.refresh(signal, this.token === null)
    } catch (error) {
      if (error instanceof ApiError && error.code === 'refresh_conflict' && !conflict.retryNextTurn) {
        await new Promise((resolve) => setTimeout(resolve, this.deps.conflictWaitMs ?? 400))
        if (signal.aborted) throw error
        if (turn.over) {
          conflict.retryNextTurn = true
          return undefined
        }
        return await this.deps.refresh(signal, this.token === null)
      }
      throw error
    }
  }

  /** Takes a session. True when it is someone else's than the last one: another user, vendor or role. */
  private adopt(session: SessionResponse, here = false): boolean {
    const next = { userId: session.user.id, vendorId: session.vendor.id, role: roleOf(session.user.role) }
    const last = this.lastIdentity
    const changed = last !== null && (last.userId !== next.userId || last.vendorId !== next.vendorId || last.role !== next.role)
    if (changed) {
      // The refresh cookie now belongs to someone else, or to another role (another tab signed out
      // and in, and this one missed it), or another seller signed in after a session ran out: nothing
      // read or typed for the previous one may carry over.
      clearDrafts()
      clearSensitiveState()
      this.deps.onCleared()
    }
    this.lastIdentity = next
    this.token = session.access_token
    this.set({
      status: 'signedIn',
      user: session.user,
      vendor: session.vendor,
      role: roleOf(session.user.role),
      expired: false,
      signedOutByUser: false,
      signOutUnconfirmed: false,
      // A renewal of the same seller's session keeps it.
      signedInHere: here || (this.state.signedInHere && !changed),
    })
    this.scheduleRenewal(session.expires_in * (this.deps.renewAt ?? 0.8))
    return changed
  }

  private scheduleRenewal(seconds: number): void {
    clearTimeout(this.renewTimer)
    if (this.closed) return
    this.renewTimer = setTimeout(() => void this.renew(), Math.max(1, seconds) * 1000)
  }

  private end(options: { expired: boolean; byUser?: boolean; unconfirmed?: boolean }): void {
    this.endings += 1
    this.clearToken()
    // A session that ran out keeps the unsaved forms for the next sign-in (if that is the same seller);
    // a sign-out does not, and has nothing left to compare the next one with.
    if (!options.expired) {
      clearDrafts()
      this.lastIdentity = null
    }
    // Typed passwords and half-filled sensitive forms never survive the session, expired or not.
    clearSensitiveState()
    this.set({ ...SIGNED_OUT, expired: options.expired, signedOutByUser: options.byUser === true, signOutUnconfirmed: options.unconfirmed === true })
    this.deps.onCleared()
  }

  private clearToken(): void {
    this.token = null
    clearTimeout(this.renewTimer)
  }

  // --- other tabs ------------------------------------------------------------------------------

  private onTabMessage(message: unknown): void {
    const type = typeof message === 'object' && message !== null ? (message as { type?: unknown }).type : undefined
    if (type === 'logout' || type === 'login') {
      this.signedInSince = type === 'login'
      this.settled = type === 'login' ? pendingSignOut() : null
    }
    if (type === 'logout') this.noteSignOut()
    if (type === 'login') this.giveUpOldRenewal(true)
    if (type === 'logout' && this.state.status !== 'signedOut') {
      this.end({ expired: false, byUser: true })
    } else if (type === 'logout') {
      // Already signed out here, but a renewal that a sign-in elsewhere started is for a session that
      // has now ended too: it must not sign this tab in when it answers.
      this.endings += 1
    } else if (type === 'login' && this.state.status !== 'signedIn') {
      void this.renew()
    }
  }

  private set(next: SessionState): void {
    this.state = next
    for (const listener of this.listeners) listener()
  }
}
