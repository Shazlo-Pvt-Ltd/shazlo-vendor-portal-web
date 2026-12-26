import createClient from 'openapi-fetch'
import { ApiError, NetworkError, errorFromResponse } from './errors'
import type { paths as ApiPaths } from './schema'

export type { ApiPaths }

export const DEFAULT_TIMEOUT_MS = 15_000
/** For the bulk import, which uploads a whole spreadsheet and is validated row by row. */
export const LONG_TIMEOUT_MS = 120_000

/** Paths whose requests are given {@link LONG_TIMEOUT_MS}. */
const LONG_PATHS = ['/v1/vendor/products/import']

export interface ApiClientOptions {
  /** The vendor-api origin, from `VITE_VENDOR_API_URL`. */
  baseUrl: string
  /** The current access token, if any. Read on every request, so a refreshed token is used at once. */
  getAccessToken?: () => string | null | undefined | Promise<string | null | undefined>
  /**
   * Called on a `401` from any endpoint except `/v1/auth/*`, while {@link getAccessToken} still gives
   * a token. Return true after renewing the session: the request is then sent once more with the new
   * token. Concurrent calls should share one renewal.
   */
  onUnauthorized?: () => Promise<boolean>
  /**
   * Whose session it is; null when signed out. A call that outlives its session is not repeated with the
   * next seller's token, and {@link onApiError} does not hear of it.
   */
  getOwner?: () => string | null
  /** Called with every {@link ApiError} before it is thrown (the session watches for blocked vendors). */
  onApiError?: (error: ApiError) => void
  timeoutMs?: number
  longTimeoutMs?: number
  /** Replaces `fetch`; for tests. */
  fetch?: typeof fetch
}

export type ApiClient = ReturnType<typeof createApiClient>

/**
 * The only way the portal talks to vendor-api. Paths, parameters and bodies are typed from
 * `openapi.json` ({@link ApiPaths}). It always sends the cookie (the refresh cookie must reach `/v1/auth/*`), adds the
 * access token, and throws instead of returning an error object:
 * - {@link ApiError} for any non-2xx answer;
 * - {@link NetworkError} when nothing answers or the timeout passes;
 * - the browser's own `AbortError` when the caller cancels (TanStack Query does this on unmount).
 */
export function createApiClient(options: ApiClientOptions) {
  const baseFetch = options.fetch
  const shortMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const longMs = options.longTimeoutMs ?? LONG_TIMEOUT_MS

  const attempt = async (input: Request): Promise<Response> => {
    const token = await options.getAccessToken?.()
    const headers = new Headers(input.headers)
    if (token) {
      headers.set('Authorization', `Bearer ${token}`)
    }
    const isLong = LONG_PATHS.some((path) => new URL(input.url).pathname === path)

    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, isLong ? longMs : shortMs)
    const onCallerAbort = () => controller.abort()
    if (input.signal.aborted) {
      controller.abort()
    } else {
      input.signal.addEventListener('abort', onCallerAbort, { once: true })
    }

    try {
      const request = new Request(input, { headers, signal: controller.signal })
      const response = await (baseFetch ?? fetch)(request)
      if (!response.ok) {
        throw await errorFromResponse(response)
      }
      // The caller's abort stays connected: the body is still to be read, and a caller that has
      // given up (a sign-out during a password change) must not get an answer later.
      return response
    } catch (error) {
      input.signal.removeEventListener('abort', onCallerAbort)
      if (error instanceof ApiError) {
        throw error
      }
      if (timedOut) {
        throw new NetworkError('timeout')
      }
      if (input.signal.aborted) {
        throw error
      }
      throw new NetworkError('network')
    } finally {
      clearTimeout(timer)
    }
  }

  const apiFetch = async (input: Request): Promise<Response> => {
    const isAuthCall = new URL(input.url).pathname.startsWith('/v1/auth/')
    const owner = options.getOwner?.()
    const isOwners = () => options.getOwner?.() === owner
    // A request body can be read once; keep a copy for the retry.
    const retryCopy = options.onUnauthorized && !isAuthCall ? input.clone() : undefined
    try {
      return await attempt(input)
    } catch (error) {
      // Only a session that still holds a token is renewed: a 401 for a call made without one (an
      // editor's autosave as it unmounts after a sign-out) must not sign the seller back in.
      if (error instanceof ApiError && error.status === 401 && retryCopy && options.onUnauthorized && isOwners() && (await options.getAccessToken?.())) {
        if ((await options.onUnauthorized()) && isOwners()) {
          try {
            return await attempt(retryCopy)
          } catch (retryError) {
            if (retryError instanceof ApiError && isOwners()) options.onApiError?.(retryError)
            throw retryError
          }
        }
      }
      if (error instanceof ApiError && isOwners()) options.onApiError?.(error)
      throw error
    }
  }

  return createClient<ApiPaths>({
    baseUrl: options.baseUrl,
    credentials: 'include',
    fetch: apiFetch,
  })
}
