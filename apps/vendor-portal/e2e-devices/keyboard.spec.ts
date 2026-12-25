import { execFileSync } from 'node:child_process'
import { expect, type Locator, type Page } from '@playwright/test'
import { onAndroid } from '../../../test/devices/matrix'
import { test } from '../../../test/devices/test'
import { DEMO } from '../e2e/support'

// Only a real phone has an on-screen keyboard: the emulated ones never open one.
test.skip(!onAndroid, 'needs a real on-screen keyboard')

const adb = (...words: string[]) => execFileSync('adb', ['shell', ...words])
const tap = (x: number, y: number) => adb('input', 'tap', String(Math.round(x)), String(Math.round(y)))

/**
 * A finger on the phone's glass, where the page draws this. Chrome opens the keyboard for nothing less,
 * and Playwright's own click looks for things as if the keyboard had not moved the page.
 */
async function press(page: Page, target: Locator) {
  // Opening the keyboard glides the page along; a touch aimed meanwhile lands beside the target.
  const place = () => target.evaluate((el) => `${Math.round(el.getBoundingClientRect().top)} ${Math.round(window.visualViewport!.offsetTop)} ${Math.round(window.visualViewport!.height)}`)
  let still = 0
  let last = ''
  await expect.poll(async () => {
    const now = await place()
    still = now === last ? still + 1 : 0
    last = now
    return still
  }, { message: 'the page comes to rest', intervals: [300] }).toBeGreaterThanOrEqual(3)
  await target.evaluate((el) => {
    const own = window as Window & { touched?: string; clicked?: string }
    const what = (e: MouseEvent) => (el.contains(e.target as Node) ? 'it' : `${(e.target as Element).outerHTML.slice(0, 120)} at ${e.clientX}, ${e.clientY}`)
    own.touched = own.clicked = 'nothing'
    window.addEventListener('pointerdown', (e) => (own.touched = what(e)), { once: true, capture: true })
    window.addEventListener('click', (e) => (own.clicked = what(e)), { once: true, capture: true })
  })
  const at = await target.evaluate((el) => {
    const { left, top, width, height } = el.getBoundingClientRect()
    const view = window.visualViewport!
    const corner = (window as Window & { pageCorner?: { x: number; y: number } }).pageCorner!
    return { x: (corner.x + left + width / 2 - view.offsetLeft) * devicePixelRatio, y: (corner.y + top + height / 2 - view.offsetTop) * devicePixelRatio }
  })
  tap(at.x, at.y)
  await expect.poll(() => page.evaluate(() => (window as Window & { touched?: string }).touched), { message: 'the touch lands on it' }).toBe('it')
  // The click comes a moment later, where the page is by then.
  await expect.poll(() => page.evaluate(() => (window as Window & { clicked?: string }).clicked), { message: 'and so does its click' }).toBe('it')
}

/** Where the page's corner is on the glass, under the phone's own bars: from one touch at the page's edge. */
async function findThePage(page: Page) {
  await page.evaluate(() => {
    const own = window as Window & { pageCorner?: { x: number; y: number } }
    window.addEventListener('pointerdown', (e) => (own.pageCorner = { x: e.screenX - e.clientX, y: e.screenY - e.clientY }), { once: true, capture: true })
  })
  const middle = await page.evaluate(() => ({ x: 8 * devicePixelRatio, y: (screen.height / 2) * devicePixelRatio }))
  await expect(async () => {
    // A slow emulator says "Pixel Launcher isn't responding" over the page. The box goes with the launcher.
    adb('am', 'force-stop', 'com.google.android.apps.nexuslauncher')
    tap(middle.x, middle.y)
    await expect.poll(() => page.evaluate(() => 'pageCorner' in window), { message: 'the touch reaches the page', timeout: 4000 }).toBe(true)
  }).toPass({ timeout: 25_000 })
}

test('Save stays above the on-screen keyboard, and works from there', async ({ page }) => {
  await page.goto('/login?next=%2Fpayouts')
  await page.getByLabel('Work email').fill(DEMO.email)
  await page.getByLabel('Password', { exact: true }).fill(DEMO.password)
  // The keyboard may be open already, and then Playwright's own press misses the button.
  await page.getByLabel('Password', { exact: true }).press('Enter')
  await page.waitForURL((url) => url.pathname === '/payouts')
  // First of all: the touch may land on something.
  await findThePage(page)
  await page.getByRole('radio', { name: 'UPI ID' }).check()
  await page.getByRole('textbox', { name: 'UPI ID' }).fill('kalkistudio@okhdfcbank')
  const password = page.getByLabel('Your Shazlo password')
  await password.scrollIntoViewIfNeeded()
  await press(page, password)
  await expect(password).toBeFocused()
  await password.fill(DEMO.password)
  // The 48 px bar over the keyboard opens without it too.
  const keyboard = () => page.evaluate(() => Math.round(window.innerHeight - window.visualViewport!.height))
  await expect.poll(keyboard, { message: 'the keyboard opens' }).toBeGreaterThan(120)

  const save = page.getByRole('button', { name: 'Save' })
  // How far the button is from being wholly in the part of the page above the keyboard.
  const hidden = () =>
    save.evaluate((button) => {
      const { top, bottom } = button.getBoundingClientRect()
      const view = window.visualViewport!
      return Math.round(Math.max(view.offsetTop - top, bottom - (view.offsetTop + view.height), 0))
    })
  await expect.poll(hidden, { message: 'pixels of Save out of sight' }).toBe(0)

  await press(page, save)
  await expect(page.getByText('Payouts saved')).toBeVisible()
})
