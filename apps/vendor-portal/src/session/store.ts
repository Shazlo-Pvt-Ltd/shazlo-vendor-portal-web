import type { components } from '../api/schema'
import { ApiError, NetworkError } from '../api/errors'
import { clearSensitiveState } from '../security/sensitiveState'
import { clearDrafts } from './drafts'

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
  /** True after a sign-in on this page; false when a page load (or another tab) brought the session. */
  signedInHere: boolean
}

export interface SessionDeps {
  /** `POST /v1/auth/refresh`: the new session. Throws `ApiError` or `NetworkError`. */
  refresh: () => Promise<SessionResponse>
  /** `POST /v1/auth/logout`. Failure is ignored: the local session ends either way. */
  logout: () => Promise<void>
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
  signedInHere: false,
}
const LOADING: SessionState = { ...SIGNED_OUT, status: 'loading' }

export const SESSION_CHANNEL = 'shazlo-vendor-session'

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
 * cookie the browser holds. Nothing here touches web storage. Only the words `login` and `logout`
 * travel between tabs, never a token.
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
   * Takes a session a login call returned. It also starts the store when nothing has yet (the app
   * starts it through AuthProvider), so renewal, sign-out and the other tabs always work; a later
   * `start()` then keeps this session instead of refreshing it.
   */
  signIn(session: SessionResponse): void {
    this.open()
    this.started ??= Promise.resolve()
    // A renewal from before (another tab's sign-in started one) belongs to no session now.
    this.endings += 1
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

  /** The user's own sign-out. */
  async logout(): Promise<void> {
    try {
      await this.deps.logout()
    } catch {
      // The cookie may already be gone or the network down; the local session ends regardless.
    }
    this.end({ expired: false, byUser: true })
    this.channel?.postMessage({ type: 'logout' })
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
   * (the new session is taken, but a request made for the previous one must not be sent again).
   */
  renew = (): Promise<boolean> => {
    const endings = this.endings
    if (this.inFlight && this.inFlight.endings === endings) return this.inFlight.promise
    // One that started before the session ended will throw its answer away (another tab may sign in
    // right after signing out): queue a fresh one behind it, so two refreshes never race for the cookie.
    // It belongs to the session as it is now: if that ends too while it waits, it is not sent at all.
    const before = this.inFlight?.promise
    const promise: Promise<boolean> = (before ? before.then(() => this.doRenew(endings)) : this.doRenew(endings)).finally(() => {
      if (this.inFlight?.promise === promise) this.inFlight = undefined
    })
    this.inFlight = { promise, endings }
    return promise
  }

  private async doRenew(endings: number): Promise<boolean> {
    const hadSession = this.state.status === 'signedIn'
    const stale = () => this.closed || endings !== this.endings
    if (stale()) return false
    try {
      const session = await this.refreshWithConflictRetry()
      // Signed out (here or in another tab) or blocked while the refresh ran: its answer belongs to nobody.
      if (stale()) return false
      // Someone else's session (another user, vendor or role): the caller's request was built for the
      // previous one, and resending it with this token would write it into the wrong account.
      return !this.adopt(session)
    } catch (error) {
      if (stale()) return false
      if (error instanceof ApiError && error.code === 'vendor_not_allowed') {
        this.markBlocked()
      } else if (error instanceof ApiError && error.status === 401) {
        this.end({ expired: hadSession })
      } else if (error instanceof NetworkError || error instanceof ApiError) {
        // The server is unreachable or failing: the session may still be good, so do not sign out.
        if (this.state.status === 'loading') this.set({ ...this.state, status: 'unavailable' })
        else this.scheduleRenewal(15)
      } else {
        this.end({ expired: hadSession })
      }
      return false
    }
  }

  /** `409 refresh_conflict`: another tab used the token a moment ago; its new cookie works. */
  private async refreshWithConflictRetry(): Promise<SessionResponse> {
    try {
      return await this.deps.refresh()
    } catch (error) {
      if (error instanceof ApiError && error.code === 'refresh_conflict') {
        await new Promise((resolve) => setTimeout(resolve, this.deps.conflictWaitMs ?? 400))
        return await this.deps.refresh()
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

  private end(options: { expired: boolean; byUser?: boolean }): void {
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
    this.set({ ...SIGNED_OUT, expired: options.expired, signedOutByUser: options.byUser === true })
    this.deps.onCleared()
  }

  private clearToken(): void {
    this.token = null
    clearTimeout(this.renewTimer)
  }

  // --- other tabs ------------------------------------------------------------------------------

  private onTabMessage(message: unknown): void {
    const type = typeof message === 'object' && message !== null ? (message as { type?: unknown }).type : undefined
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
