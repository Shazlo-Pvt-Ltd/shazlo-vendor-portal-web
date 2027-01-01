import { useEffect, useRef, type KeyboardEvent, type MouseEvent } from 'react'

// A button's handlers when one press is one request. The second click of a double-click is not
// another press, and neither is a held Enter repeating. (Two clicks that land before the button
// redraws as disabled are caught where the request is sent.)
export const onePress = (press: () => void) => ({
  onClick: (event: MouseEvent) => {
    if (event.detail <= 1) press()
  },
  onKeyDown: (event: KeyboardEvent) => {
    if (event.repeat && event.key === 'Enter') event.preventDefault()
  },
})

// A request whose button is not yet disabled when the second click lands: while one is out, another
// call waits on that same one instead of sending again.
export function useOneAtATime<A extends unknown[], R>(send: (...args: A) => Promise<R>) {
  const out = useRef<Promise<R> | null>(null)
  return (...args: A) =>
    (out.current ??= send(...args).finally(() => {
      out.current = null
    }))
}

// A button is disabled while it works, and a browser drops the focus of a disabled button: to the
// page, or in a dialog to what holds the button. When the work is done, put the keyboard back on the
// first of these that can take it.
export function useFocusAfter(working: boolean, targets: () => (HTMLElement | null | undefined)[]) {
  const was = useRef(working)
  useEffect(() => {
    const finished = was.current && !working
    was.current = working
    if (!finished) return
    const usable = targets().filter((el): el is HTMLElement => !!el && !el.matches(':disabled'))
    const active = document.activeElement
    const lost = !active || active === document.body || active.matches(':disabled') || (active.getAttribute('tabindex') === '-1' && usable.some((el) => active.contains(el)))
    if (lost) usable[0]?.focus()
  })
}
