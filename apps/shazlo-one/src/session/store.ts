import { ApiError } from '../api/http'
import type { components } from '../api/identity'
import { clearSensitiveState } from '../security/sensitiveState'
import { clearSignOutPending, createTurns, markSignOutPending, pendingSignOut, TurnTimeoutError, turnsCoverTabs, type Turn } from './signOut'

type SessionResponse = components['schemas']['SessionResponse']
type TokenResponse = components['schemas']['TokenResponse']
export type Admin = components['schemas']['AdminProfile']

/**
 * What the session is doing. `unavailable`: identity-api could not be reached while the page loaded,
 * which is not the same as signed out (the refresh cookie may still be good).
 */
export interface SessionState {
  status: 'checking' | 'signed_out' | 'signed_in' | 'unavailable'
  admin: Admin | null
  /** Why a session ended: on its own (`expired`), or the admin signed out, here or in another tab. */
  reason?: 'expired' | 'signed_out'
  /** The server could not be told about the sign-out: the sign-in page says so, and the next load tries again. */
  signOutUnconfirmed?: boolean
}

/** A token for one module's backend, from `POST /v1/auth/token`. */
export interface ModuleToken {
  accessToken: string
  audience: string
  /** Epoch milliseconds when it was issued: with `expiresAt` it gives the token's own life. */
  issuedAt: number
  /** Epoch milliseconds. Never later than the identity token it was exchanged with. */
  expiresAt: number
}

/** `403 audience_not_allowed`: none of the admin's roles may use that module. */
export class AudienceNotAllowedError extends Error {
  constructor(readonly audience: string) {
    super('Your account is not allowed to open this module.')
    this.name = 'AudienceNotAllowedError'
  }
}

/** `400 unknown_audience`: identity-api does not know the module's backend. */
export class UnknownAudienceError extends Error {
  constructor(readonly audience: string) {
    super('This module is not known to the server.')
    this.name = 'UnknownAudienceError'
  }
}

/** A module token was asked for with no signed-in session (or a password-change one), or it ended meanwhile. */
export class NotSignedInError extends Error {
  constructor() {
    super('There is no signed-in session.')
    this.name = 'NotSignedInError'
  }
}

type TabChannel = Pick<BroadcastChannel, 'postMessage' | 'close'> & { onmessage: ((event: MessageEvent) => void) | null }

export interface SessionDeps {
  /** `POST /v1/auth/refresh`, without the client's own 401 renewal. Throws `ApiError`. */
  /**
   * `keepalive` is set while this tab holds no session (a page load): a reload then must not drop the
   * answer, because the server has replaced the cookie by then and the next page would send the used
   * one. Never otherwise: a browser does not cancel a keepalive request, so the late answer of a
   * renewal given up here would still replace the next session's cookie.
   */
  refresh: (signal: AbortSignal, keepalive: boolean) => Promise<unknown>
  /** `POST /v1/auth/token` with this identity token. */
  exchange: (audience: string, accessToken: string) => Promise<unknown>
  /** `POST /v1/auth/logout`. The local session has already ended; a failure is remembered and tried again. */
  logout: (signal: AbortSignal) => Promise<unknown>
  /** Called when the session ends or passes to another admin: drop every cached answer of the last one. */
  onCleared: () => void
  /** The other tabs of this browser; a `BroadcastChannel` by default, `null` for none. */
  channel?: TabChannel | null
  /** Fraction of `expires_in` after which the identity token is renewed. */
  renewAt?: number
  /** How long to wait before retrying a `409 refresh_conflict`, in milliseconds. */
  conflictWaitMs?: number
  /** How long to wait before trying again when identity-api could not be reached, in seconds. */
  retryAfterOutageS?: number
}

export const SESSION_CHANNEL = 'shazlo-one-session'

/** How long a sign-out waits for the server, and for a session request under way before it. */
export const SIGN_OUT_TIMEOUT_MS = 5000
/** How long a sign-in, a password change or a renewal waits for the requests before it, here or in another tab. The first two then go ahead; a renewal is put off. */
export const SIGN_IN_WAIT_MS = 3 * SIGN_OUT_TIMEOUT_MS
/** How long a renewal in a tab without a session (a page load) waits: it has none to lose, and someone is looking at the page. */
export const PAGE_LOAD_WAIT_MS = 2000
/** How long a sign-in or a password change may take. Shorter than the others wait, so the next in turn does not go ahead of its answer. */
export const CHANGE_TIMEOUT_MS = 12_000
/**
 * How long a renewal keeps the others waiting. It is not given up then: the server may have replaced the
 * cookie already, and without the answer the next renewal would send the used one, which ends the session.
 */
export const RENEWAL_TURN_MS = 2000
/** How long a renewal may take in all; without it a server that never answers would leave a page load on its spinner. */
export const REFRESH_TIMEOUT_MS = 15_000

/** A module token this close to its end is replaced rather than handed out. */
const MODULE_TOKEN_SKEW_MS = 10_000
/** identity-api's default exchanged-token life (300 s), until the first exchange says otherwise. */
const DEFAULT_MODULE_TOKEN_TTL_MS = 300_000
/** Between a module's id and an audience in a cache key; module ids cannot contain it. */
const SCOPE_SEPARATOR = '|'
/**
 * The longest token life accepted, in seconds (identity-api allows at most an hour). A longer one would
 * overflow `setTimeout`, which then fires at once and renews in a loop.
 */
export const MAX_TOKEN_LIFE_S = 24 * 60 * 60

const isLifetime = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= MAX_TOKEN_LIFE_S

export function isAdminProfile(value: unknown): value is Admin {
  if (typeof value !== 'object' || value === null) return false
  const v = value as Partial<Admin>
  return (
    typeof v.id === 'string' &&
    v.id !== '' &&
    typeof v.email === 'string' &&
    typeof v.display_name === 'string' &&
    Array.isArray(v.roles) &&
    v.roles.every((role) => typeof role === 'string') &&
    typeof v.must_change_password === 'boolean'
  )
}

/** A session answer (login, refresh, change-password), checked rather than trusted. */
export function isSessionResponse(value: unknown): value is SessionResponse {
  if (typeof value !== 'object' || value === null) return false
  const v = value as Partial<SessionResponse>
  return typeof v.access_token === 'string' && v.access_token !== '' && isLifetime(v.expires_in) && typeof v.must_change_password === 'boolean' && isAdminProfile(v.admin)
}

/** A token-exchange answer, checked rather than trusted. */
export function isTokenResponse(value: unknown): value is TokenResponse {
  if (typeof value !== 'object' || value === null) return false
  const v = value as Partial<TokenResponse>
  return typeof v.access_token === 'string' && v.access_token !== '' && isLifetime(v.expires_in)
}

const badAnswer = () => new ApiError(502, 'bad_session_response', 'The server sent an answer Shazlo One cannot read. Try again in a moment.')

/** identity-api could not be reached or is failing (offline, 408, 429, 5xx, or a 409 that persisted), or the renewal could not get its turn: the cookie may still be good. */
function isOutage(error: unknown): boolean {
  return error instanceof TurnTimeoutError || (error instanceof ApiError && (error.status === 0 || error.status === 408 || error.status === 409 || error.status === 429 || error.status >= 500))
}

const sameRoles = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((role, i) => role === b[i])

/**
 * The admin's session (ADR 0009): a 15-minute identity-api access token kept in memory only, and the
 * HttpOnly refresh cookie the browser holds. Web storage holds one flag and nothing else: that a
 * sign-out still has to reach the server (signOut.ts). While it is set no session is restored. Only the
 * words `login` and `logout` travel between tabs, never a token. The shell is the only holder of the session:
 * each module gets a short token of its own from {@link SessionStore.getModuleToken}.
 */
export class SessionStore {
  private state: SessionState = { status: 'checking', admin: null }
  private token: string | null = null
  private tokenExpiresAt = 0
  private identityLifetimeMs = 0
  private moduleTtlMs = DEFAULT_MODULE_TOKEN_TTL_MS
  private listeners = new Set<() => void>()
  private renewTimer: ReturnType<typeof setTimeout> | undefined
  private inFlight: { promise: Promise<boolean>; endings: number } | undefined
  private started: Promise<void> | undefined
  private closed = false
  /** Bumped whenever a session ends or passes to another admin, so a module-token exchange that answers later knows it is stale. */
  private generation = 0
  /**
   * Bumped when a session ends (sign-out here or in another tab, a refused refresh) or a sign-in here
   * starts a new one: a renewal under way must not sign the tab back in, or replace the new session.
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
  private moduleTokens = new Map<string, ModuleToken>()
  private moduleRequests = new Map<string, Promise<ModuleToken>>()
  /** Bumped when a module's tokens are dropped, so an exchange that started before does not keep its token. */
  private scopeEpochs = new Map<string, number>()
  private channel: TabChannel | null | undefined

  constructor(private readonly deps: SessionDeps) {
    this.open()
  }

  private open(): void {
    this.closed = false
    if (this.channel) return
    this.channel = this.deps.channel === undefined ? (typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(SESSION_CHANNEL)) : this.deps.channel
    if (this.channel) this.channel.onmessage = (event) => this.onTabMessage(event.data)
  }

  // --- reading ---------------------------------------------------------------------------------

  get = (): SessionState => this.state

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  accessToken = (): string | null => this.token

  /** The admin and roles the current token is for; null when there is none. */
  owner(): string | null {
    const { admin } = this.state
    return this.token === null || admin === null ? null : JSON.stringify([admin.id, admin.roles])
  }

  // --- starting and ending ---------------------------------------------------------------------

  /** Restores the session from the refresh cookie after a page load. Calling it again returns the same attempt. */
  start(): Promise<void> {
    this.open()
    this.started ??= this.renew().then(() => undefined)
    return this.started
  }

  /** Tries again after `unavailable`. */
  retry(): Promise<void> {
    this.open()
    this.set({ status: 'checking', admin: null })
    this.started = this.renew().then(() => undefined)
    return this.started
  }

  /** Takes the session a sign-in or change-password call returned, and tells the other tabs. The calls go through {@link signInWith} and {@link replaceSessionWith}. */
  signIn(session: unknown): void {
    if (!isSessionResponse(session)) throw badAnswer()
    // A renewal from before (another tab's sign-in started one) belongs to no session now.
    this.endings += 1
    this.signedInSince = true
    this.giveUpOldRenewal()
    // Only once there is a new session: a sign-in that fails leaves the old sign-out owed.
    clearSignOutPending()
    this.adopt(session)
    this.channel?.postMessage({ type: 'login' })
  }

  /**
   * Runs a sign-in call and takes its session. It waits for a sign-out that is still being finished, so
   * that one cannot take the new session's cookie away. `request` must pass the signal on.
   */
  signInWith<T>(request: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const run = async () => {
      const session = (await this.untilGivenUp(request, undefined, CHANGE_TIMEOUT_MS)) as T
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
  async replaceSessionWith(request: (signal: AbortSignal) => Promise<unknown>): Promise<boolean> {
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

  private async replaceOnce(request: (signal: AbortSignal) => Promise<unknown>, signedOut: AbortSignal): Promise<boolean> {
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
        this.signIn(session)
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
  private async untilGivenUp<T>(request: (signal: AbortSignal) => Promise<T>, givenUp: AbortSignal | undefined, limitMs?: number): Promise<T | undefined> {
    const call = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    let giveUp = () => {}
    const ended = new Promise<undefined>((resolve, reject) => {
      giveUp = () => {
        // Settled before the abort, whose own error must not win.
        resolve(undefined)
        call.abort()
      }
      givenUp?.addEventListener('abort', giveUp, { once: true })
      if (limitMs === undefined) return
      timer = setTimeout(() => {
        reject(new ApiError(0, 'timeout', 'The server took too long to answer.'))
        call.abort()
      }, limitMs)
    })
    try {
      return await Promise.race([request(call.signal), ended])
    } finally {
      clearTimeout(timer)
      givenUp?.removeEventListener('abort', giveUp)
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
   * The admin's own sign-out: every tab of this browser ends its session at once. The promise settles
   * when the server has answered, or did not in time; until it confirms, no session is restored here.
   */
  async logout(): Promise<void> {
    this.signedInSince = false
    // Before the request, so closing the page while it runs does not lose it.
    const marked = markSignOutPending()
    this.noteSignOut()
    this.end('signed_out')
    this.channel?.postMessage({ type: 'logout' })
    await this.confirmSignOut(marked)
  }

  /** Tells the server about a sign-out it still has to hear of, and says so on the sign-in page if it could not be told. */
  private async confirmSignOut(marked: boolean): Promise<void> {
    if ((await this.finishSignOut(marked)) === 'failed' && this.state.status === 'signed_out') this.set({ ...this.state, signOutUnconfirmed: true })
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

  /**
   * Ends the session because it could not be kept alive (a module's token ran out while identity-api
   * could not be reached): the sign-in screen says so and sends the admin back to where they were. It
   * does not call the server (which may be what is down) and does not tell the other tabs.
   */
  expire(): void {
    if (this.state.status === 'signed_in') this.end('expired')
  }

  /** Stops timers and listeners, for unmounting. */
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
   * Gets a new identity token. Every caller while one is under way shares its answer (ten requests that
   * find the token expired cause one refresh). Resolves true when there is a session of the same admin
   * with the same roles: false when there is none, and also when the renewal brought someone else's (the
   * new session is taken, but a call made for the previous one must not be sent again). A sign-in or a
   * password change here that got in first counts as the renewal.
   */
  renew = (): Promise<boolean> => {
    const endings = this.endings
    if (this.inFlight && this.inFlight.endings === endings) return this.inFlight.promise
    // One that started before the session ended will throw its answer away (another tab may sign in
    // right after signing out): queue a fresh one behind it, so two refreshes never race for the cookie.
    // It belongs to the session as it is now: if that ends too while it waits, it is not sent at all.
    const before = this.inFlight?.promise
    const owner = this.owner()
    const promise: Promise<boolean> = (before ? before.then(() => this.doRenew(endings, owner)) : this.doRenew(endings, owner)).finally(() => {
      if (this.inFlight?.promise === promise) this.inFlight = undefined
    })
    this.inFlight = { promise, endings }
    return promise
  }

  private async doRenew(endings: number, owner: string | null): Promise<boolean> {
    const stale = () => this.closed || endings !== this.endings
    // Not needed any more: whether a newer session of the same owner is held, so the caller can go on with that.
    const replaced = () => owner !== null && this.owner() === owner
    if (stale()) return replaced()
    if (this.owesSignOut()) {
      const outcome = await this.finishSignOut()
      if (stale()) return replaced()
      if (outcome !== 'none') {
        this.end('signed_out', outcome === 'failed')
        return false
      }
    }
    try {
      const session = await this.refreshInTurn(stale)
      // Signed out (here or in another tab) while the refresh ran: its answer belongs to nobody.
      if (session === undefined || stale()) return replaced()
      // Another admin's session, or other roles: the caller's call was made for the previous one, and
      // sending it again with this token would act as someone it was not meant for.
      return !this.adopt(session)
    } catch (error) {
      if (stale()) return replaced()
      if (isOutage(error)) {
        // identity-api is down, slow or busy: a signed-in session stays and is tried again soon.
        if (this.state.status === 'signed_in') this.scheduleRenewal(this.deps.retryAfterOutageS ?? 15)
        else if (this.state.status === 'checking') this.set({ status: 'unavailable', admin: null })
      } else if (this.state.status !== 'signed_out') {
        // Refused (401, or any other answer that says the cookie is no good): the session is over.
        this.end(this.state.status === 'signed_in' ? 'expired' : undefined)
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
      return this.untilGivenUp((signal) => this.refreshWithConflictRetry(signal, turn, conflict), call.signal, REFRESH_TIMEOUT_MS)
    }
    while (!stale()) {
      const wait = this.token === null ? { waitMs: PAGE_LOAD_WAIT_MS, late: 'run' as const } : { waitMs: SIGN_IN_WAIT_MS, late: 'throw' as const }
      const session = await this.inTurn(run, { ...wait, shared: true, holdMs: RENEWAL_TURN_MS })
      if (session !== undefined) return session
    }
    return undefined
  }

  /**
   * `409 refresh_conflict`: another tab used the cookie a moment ago, and the browser now holds its new
   * one. Tried once more, but not out of turn, where a password change may be replacing the cookie: then
   * it asks for the next turn (undefined).
   */
  private async refreshWithConflictRetry(signal: AbortSignal, turn: Turn, conflict: { retryNextTurn: boolean }): Promise<SessionResponse | undefined> {
    const checked = async () => {
      const session = await this.deps.refresh(signal, this.token === null)
      if (!isSessionResponse(session)) throw badAnswer()
      return session
    }
    try {
      return await checked()
    } catch (error) {
      if (!(error instanceof ApiError) || error.code !== 'refresh_conflict' || conflict.retryNextTurn) throw error
      await new Promise((resolve) => setTimeout(resolve, this.deps.conflictWaitMs ?? 400))
      if (signal.aborted) throw error
      if (turn.over) {
        conflict.retryNextTurn = true
        return undefined
      }
      return await checked()
    }
  }

  /** Takes a session. True when it is someone else's than the one held: another admin, or other roles. */
  private adopt(session: SessionResponse): boolean {
    const profile = session.admin
    const previous = this.state.admin
    const changed = previous !== null && (previous.id !== profile.id || !sameRoles(previous.roles, profile.roles))
    if (previous !== null && previous.id !== profile.id) {
      // The cookie now belongs to another admin (another tab signed out and in, and this one missed it):
      // nothing of the previous admin may carry over.
      this.forgetModuleTokens()
      clearSensitiveState()
      this.deps.onCleared()
    } else if (session.must_change_password) {
      // A password-change token gets no module tokens at all.
      this.forgetModuleTokens()
    } else if (previous !== null && !sameRoles(previous.roles, profile.roles)) {
      // New roles: the module tokens were issued for the old ones, and cached answers were read with them.
      this.forgetModuleTokens()
      this.deps.onCleared()
    }
    this.token = session.access_token
    this.tokenExpiresAt = Date.now() + session.expires_in * 1000
    this.identityLifetimeMs = session.expires_in * 1000
    this.set({ status: 'signed_in', admin: { ...profile, must_change_password: session.must_change_password } })
    this.scheduleRenewal(session.expires_in * (this.deps.renewAt ?? 0.8))
    return changed
  }

  private scheduleRenewal(seconds: number): void {
    clearTimeout(this.renewTimer)
    if (this.closed) return
    this.renewTimer = setTimeout(() => void this.renew(), Math.max(1, seconds) * 1000)
  }

  private end(reason?: SessionState['reason'], signOutUnconfirmed = false): void {
    this.endings += 1
    this.clearToken()
    // Typed passwords and temporary passwords never outlive the session, expired or not.
    clearSensitiveState()
    this.set({ status: 'signed_out', admin: null, reason, ...(signOutUnconfirmed && { signOutUnconfirmed }) })
    this.deps.onCleared()
  }

  private clearToken(): void {
    this.token = null
    this.tokenExpiresAt = 0
    this.forgetModuleTokens()
    clearTimeout(this.renewTimer)
  }

  /** Drops every module token, and makes an exchange under way throw its answer away. */
  private forgetModuleTokens(): void {
    this.generation += 1
    this.moduleTokens.clear()
    this.moduleRequests.clear()
  }

  // --- module tokens ---------------------------------------------------------------------------

  /**
   * A token for one module's backend (`POST /v1/auth/token`), kept until it nears its end. Callers asking
   * at the same time share one exchange. `scope` says whose token it is (the module's id): tokens are
   * kept per scope, never shared, so two modules on one backend each get their own and
   * {@link dropModuleTokens} can drop one module's when its page is left. With `fresh` a new token is
   * asked for even while a kept one is good (a refresh).
   *
   * Throws {@link AudienceNotAllowedError}, {@link UnknownAudienceError} or {@link NotSignedInError};
   * other failures are the API client's `ApiError`.
   */
  getModuleToken(audience: string, scope: string = audience, options: { fresh?: boolean } = {}): Promise<ModuleToken> {
    if (!this.canExchange()) return Promise.reject(new NotSignedInError())
    const key = `${scope}${SCOPE_SEPARATOR}${audience}`
    const cached = this.moduleTokens.get(key)
    if (!options.fresh && cached && cached.expiresAt - Date.now() > MODULE_TOKEN_SKEW_MS) return Promise.resolve(cached)
    let pending = this.moduleRequests.get(key)
    if (!pending) {
      const request: Promise<ModuleToken> = this.exchangeFor(audience, scope, key).finally(() => {
        if (this.moduleRequests.get(key) === request) this.moduleRequests.delete(key)
      })
      pending = request
      this.moduleRequests.set(key, pending)
    }
    return pending
  }

  /** Forgets every token kept for one module (its page was left, or it is being reloaded). */
  dropModuleTokens(scope: string): void {
    const prefix = `${scope}${SCOPE_SEPARATOR}`
    for (const key of [...this.moduleTokens.keys()]) if (key.startsWith(prefix)) this.moduleTokens.delete(key)
    for (const key of [...this.moduleRequests.keys()]) if (key.startsWith(prefix)) this.moduleRequests.delete(key)
    this.scopeEpochs.set(scope, (this.scopeEpochs.get(scope) ?? 0) + 1)
  }

  /** Only a signed-in admin who has changed any temporary password has roles to exchange. */
  private canExchange(): boolean {
    return this.state.status === 'signed_in' && this.state.admin !== null && !this.state.admin.must_change_password
  }

  private async exchangeFor(audience: string, scope: string, key: string): Promise<ModuleToken> {
    const epoch = this.scopeEpochs.get(scope) ?? 0
    const generation = this.generation
    const remaining = this.tokenExpiresAt - Date.now()
    if (remaining <= MODULE_TOKEN_SKEW_MS) {
      // Too old to ask with at all.
      if (!(await this.renew())) throw new NotSignedInError()
    } else if (remaining < this.moduleTtlMs && this.identityLifetimeMs > this.moduleTtlMs) {
      // It would end before the module token should: renew first so the module token gets its whole life.
      await this.renew()
    }
    if (!this.canExchange()) throw new NotSignedInError()
    let from = { token: this.token, expiresAt: this.tokenExpiresAt }
    let answer: TokenResponse
    try {
      answer = await this.exchangeOnce(audience, from.token)
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 401) throw typed(error, audience)
      // The identity token was refused (revoked, or ran out): renew once and try again.
      if (!(await this.renew()) || !this.canExchange()) throw new NotSignedInError()
      from = { token: this.token, expiresAt: this.tokenExpiresAt }
      try {
        answer = await this.exchangeOnce(audience, from.token)
      } catch (retryError) {
        throw typed(retryError, audience)
      }
    }
    // The session ended, or passed to another admin or other roles, while the exchange ran.
    if (generation !== this.generation) throw new NotSignedInError()
    const issuedAt = Date.now()
    this.moduleTtlMs = answer.expires_in * 1000
    const token: ModuleToken = { accessToken: answer.access_token, audience, issuedAt, expiresAt: Math.min(issuedAt + answer.expires_in * 1000, from.expiresAt) }
    // Not kept if the module's page was left while the exchange ran.
    if ((this.scopeEpochs.get(scope) ?? 0) === epoch) this.moduleTokens.set(key, token)
    return token
  }

  private async exchangeOnce(audience: string, token: string | null): Promise<TokenResponse> {
    if (token === null) throw new NotSignedInError()
    const answer = await this.deps.exchange(audience, token)
    if (!isTokenResponse(answer)) throw badAnswer()
    return answer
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
    if (type === 'logout' && this.state.status !== 'signed_out') this.end('signed_out')
    // Already signed out here, but a renewal that a sign-in elsewhere started is for a session that has
    // now ended too: it must not sign this tab in when it answers.
    else if (type === 'logout') this.endings += 1
    // A sign-in elsewhere: restore a signed-out tab, or move one held at the password change along.
    else if (type === 'login' && (this.state.status !== 'signed_in' || this.state.admin?.must_change_password)) void this.renew()
  }

  private set(next: SessionState): void {
    this.state = next
    for (const listener of this.listeners) listener()
  }
}

function typed(error: unknown, audience: string): unknown {
  if (error instanceof ApiError && error.status === 403 && error.code === 'audience_not_allowed') return new AudienceNotAllowedError(audience)
  if (error instanceof ApiError && error.status === 400 && error.code === 'unknown_audience') return new UnknownAudienceError(audience)
  return error
}
