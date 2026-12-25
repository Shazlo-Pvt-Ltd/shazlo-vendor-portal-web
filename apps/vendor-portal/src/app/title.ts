import { useEffect, useLayoutEffect } from 'react'
import { useLocation } from 'react-router'
import { TITLE_SUFFIX } from './portalRoutes'

const name = (title: string) => {
  document.title = `${title} · ${TITLE_SUFFIX}`
}

// Set again at every address: two pages under one route, or one title, still each name the window.

/** The route's own window title, "Products · Shazlo Seller": screen readers announce it on navigation. */
export function useRouteTitle(title: string): void {
  const { pathname } = useLocation()
  useLayoutEffect(() => name(title), [title, pathname])
}

/** For a screen that knows better than its route ("Returns", not "Store details"). Set after the route's, so it stays. */
export function useDocumentTitle(title: string): void {
  const { pathname } = useLocation()
  useEffect(() => name(title), [title, pathname])
}
