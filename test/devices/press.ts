/**
 * Presses everything on a screen that can be pressed, each on a fresh copy of the screen, and says
 * what did nothing, broke the page, led nowhere, or opened a dialog with no way to close it.
 *
 * press.spec.ts proves each of these on a small page that has the fault and on one that does not.
 */
import type { ElementHandle, Frame, Page } from '@playwright/test'

export interface PressProblem {
  control: string
  problem: 'does nothing' | 'breaks the page' | 'leads nowhere' | 'opens a dialog with no way to close it' | 'cannot be pressed'
  detail?: string
}

export interface PressOptions {
  /** Opens a fresh copy of the screen and gives the page, or the frame inside it, to press in. */
  open: () => Promise<Page | Frame>
  /** Words a page shows when an address leads nowhere or the page broke. */
  lost: RegExp
  /** Controls to leave out, by name: ones that need something no test can give. */
  skip?: RegExp
  /** Press the bars around the page too. They are the same on every screen, so once is enough. */
  bars?: boolean
}

interface Control {
  index: number
  name: string
}

/** A button in a dialog that says, in words, that it leaves the dialog. A sheet of filters is left by showing the results. */
const LEAVES = /close|cancel|back|keep|not now|done|no,|stay|^show /i

export const describePresses = (problems: PressProblem[]) => problems.map(({ control, problem, detail }) => `${control} ${problem}${detail ? ` (${detail})` : ''}`)

export async function pressEverything(page: Page, { open, lost, skip, bars = false }: PressOptions): Promise<{ pressed: string[]; problems: PressProblem[] }> {
  const pressed: string[] = []
  const problems: PressProblem[] = []
  const first = await open()
  const controls = await controlsOf(first, bars)
  for (const [i, control] of controls.entries()) {
    if (skip?.test(control.name)) continue
    const target = i === 0 ? first : await open()
    const element = (await target.evaluateHandle(find, { index: control.index, name: control.name, bars })).asElement() as ElementHandle<HTMLElement> | null
    // An earlier press changed what the server holds, so this one is no longer there.
    if (!element) continue
    pressed.push(control.name)
    const problem = await press(page, target, element, lost)
    if (problem) problems.push({ control: control.name, ...problem })
  }
  return { pressed, problems }
}

/** What there is to press, once it has arrived: a dialog fades in from nothing, and may come after the page behind it. */
async function controlsOf(target: Page | Frame, bars: boolean): Promise<Control[]> {
  const end = Date.now() + 3_000
  for (;;) {
    await target.evaluate(arrived)
    const controls = await target.evaluate(list, { bars })
    if (controls.length > 0 || Date.now() > end) return controls
    await target.waitForTimeout(100)
  }
}

async function press(page: Page, target: Page | Frame, element: ElementHandle<HTMLElement>, lost: RegExp): Promise<Omit<PressProblem, 'control'> | undefined> {
  let outside = false
  let broke = ''
  const left = () => void (outside = true)
  const tabs: Promise<unknown>[] = []
  const opened = (popup: Page) => void ((outside = true), tabs.push(popup.close().catch(() => {})))
  const onError = (error: Error) => void (broke ||= error.message)
  page.on('popup', opened).on('download', left).on('filechooser', left).on('pageerror', onError)
  try {
    const before = page.url()
    const dialogs = await target.locator(DIALOG).count()
    await element.evaluate(watch)
    try {
      await element.click({ timeout: 5_000 })
    } catch (error) {
      return { problem: 'cannot be pressed', detail: (error as Error).message.split('\n').find((line) => /intercepts|outside|stable|visible|enabled/.test(line))?.trim() }
    }
    // A page that navigated away has lost the watcher; its address says so.
    const changed = async () => outside || page.url() !== before || (await target.evaluate(seen).catch(() => true))
    const end = Date.now() + 2_500
    let alive = false
    while (!alive && Date.now() < end) {
      alive = await changed()
      if (!alive) await page.waitForTimeout(100)
    }
    if (!alive) return { problem: 'does nothing' }
    if (outside) return undefined
    await page.waitForTimeout(300)
    if (broke) return { problem: 'breaks the page', detail: broke }
    const words = await target.evaluate(() => document.body.innerText).catch(() => '')
    if (lost.test(words)) return { problem: 'leads nowhere', detail: page.url() }
    const dialog = target.locator(DIALOG)
    if ((await dialog.count().catch(() => 0)) > dialogs) {
      const ways = dialog.last().getByRole('button', { name: LEAVES }).or(dialog.last().getByRole('link', { name: LEAVES }))
      if ((await ways.filter({ visible: true }).count()) === 0) return { problem: 'opens a dialog with no way to close it' }
    }
    return undefined
  } finally {
    page.off('popup', opened).off('download', left).off('filechooser', left).off('pageerror', onError)
    // The next copy of the screen sets the clock of every tab there is, and fails on one that is closing.
    await Promise.all(tabs)
  }
}

const DIALOG = '[role="dialog"]:visible, [role="alertdialog"]:visible, dialog[open]:visible'

// ---- in the page: each of these is sent to the browser as text and may use nothing from this file ----

/** Waits for what is fading or sliding in. A spinner or a skeleton never ends, so it is not waited for. */
async function arrived(): Promise<void> {
  const ending = document.getAnimations().filter((a) => Number.isFinite(Number(a.effect?.getComputedTiming().endTime)))
  await Promise.all(ending.map((a) => a.finished.catch(() => {})))
}

/** The controls worth pressing, in document order. Of a long list, the first two rows and the last. */
function list({ bars }: { bars: boolean }): Control[] {
  const CONTROLS = 'button, a[href], summary, input[type="checkbox"], input[type="radio"], [role="button"], [role="tab"], [role="switch"], [role="combobox"], [role="menuitem"]'
  const name = (el: HTMLElement) => {
    const words = el.getAttribute('aria-label') || el.innerText || (el as HTMLInputElement).labels?.[0]?.innerText || document.getElementById(el.getAttribute('aria-labelledby')?.split(' ')[0] ?? '')?.innerText || el.getAttribute('title') || ''
    return `${el.getAttribute('role') ?? el.tagName.toLowerCase()} "${words.replace(/\s+/g, ' ').trim().slice(0, 60)}"`
  }
  const worth = (el: HTMLElement) => {
    const box = el.getBoundingClientRect()
    const drawn = el instanceof HTMLInputElement ? el.parentElement! : el
    if (!drawn.checkVisibility({ opacityProperty: true, checkOpacity: true, visibilityProperty: true, checkVisibilityCSS: true }) || box.width <= 1 || box.height <= 1) return false
    if (el.closest('[aria-hidden="true"], [inert]')) return false
    // A skip link waits above the screen until it takes focus.
    if (box.bottom <= 0 && getComputedStyle(el).position === 'absolute') return false
    if ((el as HTMLButtonElement).disabled || el.getAttribute('aria-disabled') === 'true') return false
    // Hands over to the mail or phone app, which a test browser does not have.
    if (el.matches('a[href^="mailto:"], a[href^="tel:"]')) return false
    // Already where it leads, or already chosen: nothing is meant to happen.
    if (el.getAttribute('aria-current') === 'page' || el.getAttribute('aria-selected') === 'true') return false
    if (el instanceof HTMLInputElement && el.type === 'radio' && el.checked) return false
    if (el.matches('a[href]') && new URL((el as HTMLAnchorElement).href, location.href).href === location.href) return false
    if (!bars && el.closest('nav, aside, header, [role="banner"], [role="navigation"]') && !el.closest('main')) return false
    const row = el.closest('tr, li')
    if (row && !el.closest('nav')) {
      const rows = [...row.parentElement!.children]
      const at = rows.indexOf(row)
      if (rows.length > 8 && at > 1 && at < rows.length - 1) return false
    }
    return true
  }
  const dialogs = [...document.querySelectorAll('[role="dialog"], dialog[open]')].filter((el) => el.checkVisibility())
  const scope = dialogs.at(-1) ?? document.body
  return [...scope.querySelectorAll<HTMLElement>(CONTROLS)].map((el, index) => ({ el, index })).filter(({ el }) => worth(el)).map(({ el, index }) => ({ index, name: name(el) }))
}

/** The same control on a fresh copy of the screen: at the same place, or the nearest with its name. */
function find({ index, name: wanted }: { index: number; name: string; bars: boolean }): HTMLElement | null {
  const CONTROLS = 'button, a[href], summary, input[type="checkbox"], input[type="radio"], [role="button"], [role="tab"], [role="switch"], [role="combobox"], [role="menuitem"]'
  const name = (el: HTMLElement) => {
    const words = el.getAttribute('aria-label') || el.innerText || (el as HTMLInputElement).labels?.[0]?.innerText || document.getElementById(el.getAttribute('aria-labelledby')?.split(' ')[0] ?? '')?.innerText || el.getAttribute('title') || ''
    return `${el.getAttribute('role') ?? el.tagName.toLowerCase()} "${words.replace(/\s+/g, ' ').trim().slice(0, 60)}"`
  }
  const dialogs = [...document.querySelectorAll('[role="dialog"], dialog[open]')].filter((el) => el.checkVisibility())
  const scope = dialogs.at(-1) ?? document.body
  const all = [...scope.querySelectorAll<HTMLElement>(CONTROLS)]
  const same = all.map((el, at) => ({ el, at })).filter(({ el }) => name(el) === wanted && !(el as HTMLButtonElement).disabled)
  same.sort((a, b) => Math.abs(a.at - index) - Math.abs(b.at - index))
  return same[0]?.el ?? null
}

/** Starts noting what a person could notice: anything drawn, moved or focused, except the press's own ripple and ring. */
function watch(control: HTMLElement): void {
  const w = window as unknown as { __press?: { noticed: boolean; seen: () => boolean } }
  const start = { x: scrollX, y: scrollY }
  const state = { noticed: false, seen: () => state.noticed || scrollX !== start.x || scrollY !== start.y || elsewhere() }
  const elsewhere = () => {
    const now = document.activeElement
    return now !== null && now !== document.body && now !== control && !control.contains(now) && !now.contains(control)
  }
  const plain = (classes: string | null) => (classes ?? '').split(/\s+/).filter((c) => !/focus|active|hover|ripple/i.test(c)).sort().join(' ')
  new MutationObserver((records) => {
    for (const record of records) {
      const at = record.target instanceof Element ? record.target : record.target.parentElement
      if (!at || at.closest('.MuiTouchRipple-root') || at.classList.contains('MuiTouchRipple-root')) continue
      if (record.type === 'attributes' && record.attributeName === 'class' && plain(record.oldValue) === plain(at.getAttribute('class'))) continue
      if (record.type === 'attributes' && /^(tabindex|data-focus.*)$/.test(record.attributeName ?? '')) continue
      state.noticed = true
    }
  }).observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true, attributeOldValue: true })
  w.__press = state
}

function seen(): boolean {
  const state = (window as unknown as { __press?: { seen: () => boolean } }).__press
  // No watcher: the page was replaced.
  return state ? state.seen() : true
}
