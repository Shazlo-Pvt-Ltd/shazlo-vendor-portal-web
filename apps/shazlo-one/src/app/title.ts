import { useEffect } from 'react'

/** "Home · Shazlo One", "Kalki Studio · Vendors · Shazlo One": the most specific part first. */
export const pageTitle = (...parts: string[]) => [...parts, 'Shazlo One'].join(' · ')

/**
 * Sets the tab title of a shell page (screen readers announce it on navigation, WCAG 2.4.2). Every
 * page sets its own, so a module page's title, which may name a seller, never stays behind on the next.
 */
export function useDocumentTitle(title: string): void {
  useEffect(() => {
    document.title = pageTitle(title)
  }, [title])
}
