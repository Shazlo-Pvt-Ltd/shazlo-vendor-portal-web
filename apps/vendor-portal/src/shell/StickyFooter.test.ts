import { afterEach, describe, expect, it, vi } from 'vitest'
import { keyboardInset } from './StickyFooter'

// How far the action bar is lifted: what the on-screen keyboard leaves covered of the page's bottom.
const WINDOW = 800
function seen(view: { height: number; offsetTop?: number; scale?: number } | null) {
  vi.stubGlobal('innerHeight', WINDOW)
  vi.stubGlobal('visualViewport', view && { offsetTop: 0, scale: 1, ...view })
  return keyboardInset()
}

afterEach(() => vi.unstubAllGlobals())

describe('the action bar and the on-screen keyboard', () => {
  it('lifts the bar by the height of the keyboard', () => {
    expect(seen({ height: 500 })).toBe(300)
  })

  it('lifts it by what is still covered when the browser moved the page up, however little', () => {
    expect(seen({ height: 500, offsetTop: 100 })).toBe(200)
    expect(seen({ height: 500, offsetTop: 230 })).toBe(70)
    expect(seen({ height: 500, offsetTop: 300 })).toBe(0)
  })

  it('leaves it alone for the browser’s own bars, a zoomed page and a browser that cannot say', () => {
    expect(seen({ height: 740 })).toBe(0)
    expect(seen({ height: 400, scale: 2 })).toBe(0)
    expect(seen({ height: 400, scale: 2, offsetTop: 400 })).toBe(0)
    expect(seen(null)).toBe(0)
  })
})
