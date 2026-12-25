import { useEffect, useLayoutEffect } from 'react'
import { TITLE_SUFFIX } from './portalRoutes'

const name = (title: string) => {
  document.title = `${title} · ${TITLE_SUFFIX}`
}

/** The route's own window title, "Products · Shazlo Seller": screen readers announce it on navigation. */
export function useRouteTitle(title: string): void {
  useLayoutEffect(() => name(title), [title])
}

/** For a screen that knows better than its route ("Returns", not "Store details"). Set after the route's, so it stays. */
export function useDocumentTitle(title: string): void {
  useEffect(() => name(title), [title])
}
