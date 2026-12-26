import { useCallback, useMemo, useSyncExternalStore } from 'react'
import { useAppContext } from '../api/context'
import { NotSignedInError } from './store'

export function useSession() {
  const { session, identity } = useAppContext()
  const state = useSyncExternalStore(session.subscribe, session.get, session.get)

  // The answers are checked by the session before they are kept (store.ts). `renew: false`: a renewal
  // would wait for the turn these calls hold; the session renews for a password change itself.
  const signIn = useCallback(
    (email: string, password: string) => session.signInWith((signal) => identity.call((c) => c.POST('/v1/auth/login', { body: { email, password }, signal }), { renew: false })),
    [identity, session],
  )

  const changePassword = useCallback(
    async (current: string, next: string) => {
      const taken = await session.replaceSessionWith((signal) => identity.call((c) => c.POST('/v1/auth/change-password', { body: { current_password: current, new_password: next }, signal }), { renew: false }))
      // Signed out while it ran: the page that asked must not go on as if there were a session.
      if (!taken) throw new NotSignedInError()
    },
    [identity, session],
  )

  // Ends the session in every tab of this browser. It does not wait for the server: the page moves on at
  // once, and the sign-in page says so if the server could not be told.
  const signOut = useCallback(async () => {
    void session.logout()
  }, [session])
  const retry = useCallback(() => session.retry(), [session])

  const can = useCallback((roles: string[]) => Boolean(state.admin?.roles.some((r) => roles.includes(r) || r === 'super_admin')), [state.admin])

  return useMemo(() => ({ ...state, signIn, signOut, changePassword, can, retry }), [state, signIn, signOut, changePassword, can, retry])
}
