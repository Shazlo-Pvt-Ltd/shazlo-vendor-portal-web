/**
 * Layout checks that hold on every screen, engine and size: what a person would call "misaligned",
 * "cut off" or "the button does nothing because something sits on top of it". They measure the page
 * the browser laid out, so they run in any Playwright project (test/devices/matrix.ts).
 *
 * layout.spec.ts proves each rule on a small page that breaks it and on one that does not.
 */
import type { Frame, Page } from '@playwright/test'

export type LayoutRule =
  | 'sideways-scroll'
  | 'off-screen'
  | 'covered'
  | 'overlap'
  | 'crooked-row'
  | 'cut-off-text'
  | 'small-target'
  | 'zooms-on-focus'

export interface LayoutIssue {
  rule: LayoutRule
  /** The element, as a person would name it: its role or tag and its words. */
  target: string
  detail: string
}

export interface LayoutOptions {
  /** A touch screen: fingers need WCAG 2.2's 24 px (2.5.8). */
  touch?: boolean
  /** iOS Safari zooms the page when a field under 16 px takes focus, and does not zoom back. */
  iosZoom?: boolean
}

/** WCAG 2.2, 2.5.8 Target Size (Minimum). */
export const MIN_TARGET_PX = 24
/** Below this, iOS Safari zooms into a focused field. */
export const IOS_NO_ZOOM_PX = 16

/** A page, or one frame of it: a module inside Shazlo One is measured in its own frame. */
export async function layoutIssues(page: Page | Frame, options: LayoutOptions = {}): Promise<LayoutIssue[]> {
  return page.evaluate(measure, measureInput(options))
}

export const measureInput = (options: LayoutOptions): MeasureInput => ({
  touch: options.touch ?? false,
  iosZoom: options.iosZoom ?? false,
  minTarget: MIN_TARGET_PX,
  minFont: IOS_NO_ZOOM_PX,
})

/** One line per issue, for an assertion message that says what to fix. */
export function describeIssues(issues: LayoutIssue[]): string[] {
  return issues.map((issue) => `${issue.rule}: ${issue.target} (${issue.detail})`)
}

export interface MeasureInput {
  touch: boolean
  iosZoom: boolean
  minTarget: number
  minFont: number
}

/** Runs in the page (also sent as text to real Safari, safari.spec.ts): it may use nothing from this file but its argument. */
export function measure({ touch, iosZoom, minTarget, minFont }: MeasureInput): LayoutIssue[] {
  const issues: LayoutIssue[] = []
  const INTERACTIVE =
    'a[href], button, input:not([type="hidden"]), select, textarea, [role="button"], [role="tab"], [role="switch"], [role="checkbox"], [role="radio"], [role="combobox"], [role="menuitem"], [role="option"]'

  const name = (el: Element): string => {
    const words =
      el.getAttribute('aria-label') ||
      (el as HTMLElement).innerText ||
      (el as HTMLInputElement).labels?.[0]?.innerText ||
      el.getAttribute('placeholder') ||
      el.getAttribute('name') ||
      el.id
    return `${el.getAttribute('role') ?? el.tagName.toLowerCase()} "${(words ?? '').replace(/\s+/g, ' ').trim().slice(0, 60)}"`
  }
  const add = (rule: LayoutIssue['rule'], el: Element | string, detail: string) =>
    issues.push({ rule, target: typeof el === 'string' ? el : name(el), detail })
  const px = (value: number) => `${Math.round(value * 10) / 10} px`

  const visible = (el: Element): boolean => {
    if (el.closest('[aria-hidden="true"], [inert]')) return false
    // Each asked for under its old name too: Chrome before 121 knows only those.
    if (!el.checkVisibility({ opacityProperty: true, checkOpacity: true, visibilityProperty: true, checkVisibilityCSS: true, contentVisibilityAuto: true })) return false
    const box = el.getBoundingClientRect()
    // 1 px boxes are the visually-hidden pattern: there for screen readers, not for eyes.
    return box.width > 1 && box.height > 1
  }
  const ancestors = (el: Element): Element[] => {
    const list: Element[] = []
    for (let up = el.parentElement; up; up = up.parentElement) list.push(up)
    return list
  }
  // Where a control is on screen. MUI's switch holds an unseen input three times its own width and
  // cuts it to size, so an unseen input is only as big as the boxes that cut it let it be.
  const boxOf = (el: Element): DOMRect => {
    const own = el.getBoundingClientRect()
    if (visible(el)) return own
    let { left, top, right, bottom } = own
    for (const up of ancestors(el)) {
      if (!/hidden|clip/.test(getComputedStyle(up).overflow)) continue
      const cut = up.getBoundingClientRect()
      left = Math.max(left, cut.left)
      top = Math.max(top, cut.top)
      right = Math.min(right, cut.right)
      bottom = Math.min(bottom, cut.bottom)
    }
    return new DOMRect(left, top, Math.max(0, right - left), Math.max(0, bottom - top))
  }
  const scrollsSideways = (el: Element) =>
    ancestors(el).some((up) => /auto|scroll/.test(getComputedStyle(up).overflowX) && up.scrollWidth > up.clientWidth + 1 && up !== document.documentElement && up !== document.body)
  const pinned = (el: Element) => [el, ...ancestors(el)].some((up) => /fixed|sticky/.test(getComputedStyle(up).position))
  // What a finger can press: a checkbox or radio is pressed through its label too.
  const pressBox = (el: Element): DOMRect => {
    const own = boxOf(el)
    // A link stretched over its row by an ::after: the whole row is the target.
    const after = getComputedStyle(el, '::after')
    if (after.content !== 'none' && after.position === 'absolute' && getComputedStyle(el).position === 'static') {
      const row = ancestors(el).find((up) => getComputedStyle(up).position !== 'static')
      if (row) return row.getBoundingClientRect()
    }
    const label = (el as HTMLInputElement).labels?.[0]
    if (!label || !visible(label)) return own
    const other = label.getBoundingClientRect()
    const left = Math.min(own.left, other.left)
    const top = Math.min(own.top, other.top)
    return new DOMRect(left, top, Math.max(own.right, other.right) - left, Math.max(own.bottom, other.bottom) - top)
  }

  // An open dialog makes the page behind it unreachable, so only the dialog is measured.
  const dialogs = [...document.querySelectorAll('[role="dialog"], [role="alertdialog"], dialog[open]')].filter(visible)
  const scope: Element = dialogs.at(-1) ?? document.body
  // MUI draws a checkbox as an invisible native input over an icon: it is pressable though unseen.
  const shown = (el: Element) => visible(el) || (el instanceof HTMLInputElement && /checkbox|radio|file/.test(el.type) && el.parentElement !== null && visible(el.parentElement) && el.getBoundingClientRect().width > 1)
  const controls = [...scope.querySelectorAll(INTERACTIVE)].filter(shown)

  const root = document.documentElement
  if (root.scrollWidth - root.clientWidth > 0) add('sideways-scroll', 'page', `${px(root.scrollWidth - root.clientWidth)} wider than the screen`)

  for (const el of controls) {
    const box = boxOf(el)
    // A skip link waits off-screen until it takes focus.
    const waiting = box.right <= 0 || box.bottom <= 0
    if (!waiting && !scrollsSideways(el) && (box.left < -1 || box.right > root.clientWidth + 1)) {
      add('off-screen', el, `from ${px(box.left)} to ${px(box.right)} on a ${px(root.clientWidth)} screen`)
    }

    if (touch && !(el as HTMLButtonElement).disabled) {
      const press = pressBox(el)
      const inSentence = el.tagName === 'A' && getComputedStyle(el).display === 'inline'
      if (!inSentence && Math.min(press.width, press.height) < minTarget - 0.5) {
        add('small-target', el, `${px(press.width)} by ${px(press.height)}, needs ${minTarget} px`)
      }
    }

    if (iosZoom && el.matches('input:not([type="checkbox"]):not([type="radio"]):not([type="file"]):not([type="range"]), select, textarea')) {
      const size = parseFloat(getComputedStyle(el).fontSize)
      if (size < minFont) add('zooms-on-focus', el, `${px(size)} text, needs ${minFont} px`)
    }
  }

  // Two controls that share pixels: one of them takes the other's presses.
  for (let i = 0; i < controls.length; i++) {
    for (let j = i + 1; j < controls.length; j++) {
      const a = controls[i]!
      const b = controls[j]!
      if (a.contains(b) || b.contains(a) || pinned(a) !== pinned(b)) continue
      const one = boxOf(a)
      const two = boxOf(b)
      const wide = Math.min(one.right, two.right) - Math.max(one.left, two.left)
      const high = Math.min(one.bottom, two.bottom) - Math.max(one.top, two.top)
      if (wide > 2 && high > 2) add('overlap', a, `shares ${px(wide)} by ${px(high)} with ${name(b)}`)
    }
  }

  // Buttons and links side by side in one row sit on one line.
  const rows = new Set(controls.filter((el) => el.matches('button, a, [role="button"]')).map((el) => el.parentElement!))
  for (const row of rows) {
    const style = getComputedStyle(row)
    if (!/flex/.test(style.display) || !/^row/.test(style.flexDirection)) continue
    const items = [...row.children].filter((el) => el.matches('button, a, [role="button"]') && visible(el))
    for (let i = 1; i < items.length; i++) {
      const before = items[i - 1]!.getBoundingClientRect()
      const after = items[i]!.getBoundingClientRect()
      const sameLine = after.top < before.bottom && before.top < after.bottom
      const off = Math.abs((before.top + before.bottom) / 2 - (after.top + after.bottom) / 2)
      if (sameLine && off > 1.5) add('crooked-row', items[i]!, `${px(off)} off the line of ${name(items[i - 1]!)}`)
    }
  }

  // Words cut by their own box. An ellipsis is a choice, and a scrolling box can be read.
  for (const el of scope.querySelectorAll<HTMLElement>('*')) {
    if (![...el.childNodes].some((node) => node.nodeType === Node.TEXT_NODE && node.textContent!.trim())) continue
    if (!visible(el)) continue
    const style = getComputedStyle(el)
    const lineClamp = style.getPropertyValue('-webkit-line-clamp')
    const cutsX = /hidden|clip/.test(style.overflowX) && el.scrollWidth > el.clientWidth + 1 && style.textOverflow !== 'ellipsis'
    const cutsY = /hidden|clip/.test(style.overflowY) && el.scrollHeight > el.clientHeight + 2 && (lineClamp === 'none' || lineClamp === '')
    if (cutsX || cutsY) add('cut-off-text', el, `shows ${el.clientWidth} by ${el.clientHeight} of ${el.scrollWidth} by ${el.scrollHeight} px`)
  }

  // Last, because it scrolls: once a control is scrolled to, its middle must be its own.
  const start = [window.scrollX, window.scrollY] as const
  for (const el of controls) {
    if ((el as HTMLButtonElement).disabled) continue
    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })
    const box = el.getBoundingClientRect()
    const x = box.left + box.width / 2
    const y = box.top + box.height / 2
    if (x < 0 || y < 0 || x >= root.clientWidth || y >= window.innerHeight) continue
    const top = document.elementFromPoint(x, y)
    if (!top || el.contains(top) || top.contains(el)) continue
    const labels = [...((el as HTMLInputElement).labels ?? [])]
    if (labels.some((label) => label.contains(top))) continue
    // A field's own frame (MUI draws the outline and the icon beside the input).
    if (el.parentElement?.contains(top) && !top.closest('button, a')) continue
    add('covered', el, `${name(top)} is on top of it`)
  }
  window.scrollTo(start[0], start[1])

  return issues
}
