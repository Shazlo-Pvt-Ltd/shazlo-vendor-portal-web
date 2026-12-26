/**
 * Where the API client finds the session. The session code registers itself here, so the client
 * never imports the session and the session can use the client to refresh.
 */
import { ApiError } from './errors'

type TokenProvider = () => string | null | undefined

interface SessionHooks {
  getAccessToken?: TokenProvider
  /** Whose session it is: the same after a renewal, another for another user, vendor or role. */
  getOwner?: () => string | null
  onUnauthorized?: () => Promise<boolean>
  onApiError?: (error: ApiError) => void
}

let hooks: SessionHooks = {}

/** Registers the session's hooks, or clears them with `undefined`. */
export function registerSessionHooks(next: SessionHooks | undefined): void {
  hooks = next ?? {}
}

export function setAccessTokenProvider(next: TokenProvider | undefined): void {
  hooks = { ...hooks, getAccessToken: next }
}

export function currentAccessToken(): string | null | undefined {
  return hooks.getAccessToken?.()
}

/** Whose session holds the current token; null when signed out. A renewal does not change it. */
export function currentSessionOwner(): string | null {
  return currentAccessToken() ? (hooks.getOwner?.() ?? '') : null
}

/**
 * A 401: renews the session and resolves true if the request may be sent again. Only a session that
 * still holds a token is renewed, so a call made after a sign-out cannot sign the seller back in.
 */
export function handleUnauthorized(): Promise<boolean> {
  if (!hooks.getAccessToken?.()) return Promise.resolve(false)
  return hooks.onUnauthorized?.() ?? Promise.resolve(false)
}

export function handleApiError(error: ApiError): void {
  hooks.onApiError?.(error)
}

/** The seller a write belongs to: the one signed in when it started. */
export interface SessionHold {
  isSame: () => boolean
  /** Throws a 401 when that seller is not signed in any more: the next step would go into someone else's account. */
  check: () => void
}

export function holdSession(owner: string | null = currentSessionOwner()): SessionHold {
  const isSame = () => currentSessionOwner() === owner
  return {
    isSame,
    check: () => {
      if (!isSame()) throw new ApiError({ status: 401, code: 'session_changed', message: 'Your session has ended. Sign in again.' })
    },
  }
}
