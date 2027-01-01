import { expect, test, type Page } from '@playwright/test'
import { VENDORS } from './support/env'
import { createAdmin } from './support/identity'
import { moduleFrame, sidebar, signInFirstTime } from './support/shell'

// The shell and the module each have an address, and either can move first. Wherever the admin goes,
// however fast, both must end up on the page they picked last, and Back must go back one page at a time.

const PAGES = [
  { link: 'Dashboard', path: '/dashboard', heading: 'Vendor dashboard' },
  { link: 'Review queue', path: '/queue', heading: 'Review queue' },
  { link: 'All vendors', path: '/vendors', heading: 'All vendors' },
  { link: 'Publishing', path: '/publishing', heading: 'Publishing to the app' },
  { link: 'Orders', path: '/orders', heading: 'Orders' },
] as const

const pages = (page: Page) => page.getByRole('navigation', { name: 'Vendors pages' })

async function expectOn(page: Page, { path, heading }: (typeof PAGES)[number]) {
  await expect(moduleFrame(page).getByRole('heading', { level: 1, name: heading })).toBeVisible()
  await expect(page).toHaveURL(new RegExp(`${VENDORS.basePath}${path}$`))
}

test.beforeEach(async ({ page, request }) => {
  await signInFirstTime(page, await createAdmin(request, 'moves', ['super_admin']))
  await sidebar(page).getByRole('link', { name: /^Vendors/ }).click()
  await expectOn(page, PAGES[0])
})

test('picking pages faster than the module can follow ends on the last one, and stays there', async ({ page }) => {
  const visited: string[] = []
  page.on('framenavigated', (frame) => frame === page.mainFrame() && visited.push(new URL(frame.url()).pathname))
  for (const gap of [0, 50, 120, 250, 400]) {
    // The four in the module's menu: its dashboard is opened from the sidebar.
    const picked = [PAGES[1], PAGES[3], PAGES[2], PAGES[4], PAGES[3], PAGES[2]]
    visited.length = 0
    for (const { link } of picked) {
      await pages(page).getByRole('link', { name: link, exact: true }).click()
      if (gap) await page.waitForTimeout(gap)
    }
    await expectOn(page, picked.at(-1)!)
    // Time for a late answer to do harm.
    await page.waitForTimeout(1_000)
    await expectOn(page, picked.at(-1)!)
    expect(visited, `${gap} ms between clicks`).toEqual(picked.map(({ path }) => VENDORS.basePath + path))
  }
})

test('Back goes back one page at a time, through pages picked in the shell and in the module', async ({ page }) => {
  await pages(page).getByRole('link', { name: 'Review queue', exact: true }).click()
  await expectOn(page, PAGES[1])
  await pages(page).getByRole('link', { name: 'All vendors', exact: true }).click()
  await expectOn(page, PAGES[2])
  await page.goBack()
  await expectOn(page, PAGES[1])
  await page.goBack()
  await expectOn(page, PAGES[0])
  await page.goForward()
  await expectOn(page, PAGES[1])
})
