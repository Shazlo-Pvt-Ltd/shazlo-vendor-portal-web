import { getApiClient } from '../api/instance'
import { ApiError } from '../api/errors'
import { SessionStore, isSessionResponse } from './store'

/** The store wired to the real vendor-api. `onCleared` drops the query cache of the previous user. */
export function createVendorSessionStore(onCleared: () => void): SessionStore {
  return new SessionStore({
    // `keepalive`: a reload while it runs must not drop the answer. The server has replaced the cookie by
    // then, and the next page would send the used one, which ends the session.
    refresh: async (signal) => {
      const { data } = await getApiClient().POST('/v1/auth/refresh', { signal, keepalive: true })
      if (!isSessionResponse(data)) {
        throw new ApiError({ status: 502, code: 'bad_session_response', message: 'The server sent an unexpected answer.' })
      }
      return data
    },
    logout: async (signal) => {
      await getApiClient().POST('/v1/auth/logout', { signal })
    },
    onCleared,
  })
}
