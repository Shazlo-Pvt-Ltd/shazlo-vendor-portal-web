import { createContext, useContext, useState } from 'react'
import type { createBrowserRouter, Location } from 'react-router'

type Router = Pick<ReturnType<typeof createBrowserRouter>, 'state'>

export const RouterContext = createContext<Router | null>(null)

/**
 * Reads the address the module is at, or on its way to. `useLocation` is the address of
 * the page that is drawn, which stays the old one while the next page gets ready.
 */
export function useAddress(): () => Pick<Location, 'pathname' | 'search'> {
  const router = useContext(RouterContext)
  if (!router) throw new Error('useAddress needs a RouterContext')
  const [read] = useState(() => () => router.state.navigation.location ?? router.state.location)
  return read
}
