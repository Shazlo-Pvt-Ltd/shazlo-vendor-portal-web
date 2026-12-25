import { ApiError } from './errors'
import { currentSessionOwner } from './session'

/** The wait when a 429 does not say how long. */
const DEFAULT_WAIT_SECONDS = 30

/** Saves held now: the browser warns before the tab closes while there is one. */
let held = 0
const warnOnClose = (event: BeforeUnloadEvent) => event.preventDefault()

/**
 * Sends a product write, again after `Retry-After` for as long as vendor-api takes no more for now
 * (429), so a save is held and never dropped: the editor shows "Saving…" meanwhile, and the browser
 * warns before the tab closes on it. vendor-api did nothing with a write it answered 429, so
 * sending it again is safe. It gives up with the 429 when the seller signs out or someone else's
 * session takes over: nobody else's session may send it. `signal` cancels it (an AbortError)
 * before it is sent and while it is held.
 */
export async function untilAllowed<T>(send: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  const owner = currentSessionOwner()
  let holding = false
  try {
    for (;;) {
      if (signal?.aborted) throw new DOMException('The save was cancelled.', 'AbortError')
      try {
        return await send()
      } catch (error) {
        if (!(error instanceof ApiError) || error.status !== 429) throw error
        if (!holding) {
          holding = true
          held += 1
          window.addEventListener('beforeunload', warnOnClose)
        }
        const until = Date.now() + (error.retryAfter ?? DEFAULT_WAIT_SECONDS) * 1000
        // In short steps, to notice a sign-out or a cancellation.
        do {
          await new Promise((resolve) => setTimeout(resolve, Math.min(1000, Math.max(50, until - Date.now()))))
          if (owner === null || currentSessionOwner() !== owner) throw error
        } while (Date.now() < until && !signal?.aborted)
      }
    }
  } finally {
    if (holding) {
      held -= 1
      if (held === 0) window.removeEventListener('beforeunload', warnOnClose)
    }
  }
}
