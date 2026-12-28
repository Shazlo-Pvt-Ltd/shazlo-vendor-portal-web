import { expect, test, type Locator, type Page } from '@playwright/test'
import { savePayout, settle, signIn } from '../e2e/support'

// What test/devices/layout.ts cannot know is wrong: things that line up with each other, words with
// too little room, and bars that rest where they should. Measured in the browser, at the widths where
// they were off. Runs in Chrome once: a width is a width in every browser.

const box = async (locator: Locator) => (await locator.boundingBox())!
const middle = (b: { y: number; height: number }) => b.y + b.height / 2

async function at(page: Page, width: number, height: number, path: string) {
  await page.setViewportSize({ width, height })
  await signIn(page, path)
  await settle(page)
}

async function openImport(page: Page) {
  await savePayout(page)
  const back = page.getByRole('banner').getByRole('link', { name: /^Back/ })
  if (await back.isVisible()) await back.click()
  await page.getByRole('link', { name: /^Products/ }).first().click()
  await page.getByRole('main').getByRole('link', { name: 'Bulk import' }).click()
  await expect(page.getByRole('dialog', { name: 'Bulk import' })).toBeVisible()
  await settle(page)
  await page.waitForFunction(() => document.getAnimations().every((animation) => animation.playState !== 'running'))
}

test.describe('laptops and tablets', () => {
  test.skip(({ isMobile }) => isMobile, 'measured once, on the laptop')

  for (const width of [1024, 1180, 1280, 1440]) {
    test(`the product table has room for names at ${width} px, and does not scroll sideways`, async ({ page }) => {
      await at(page, width, 800, '/products')
      const table = page.getByRole('table', { name: 'Products' })
      const links = await table.getByRole('row').locator('a[href*="/products/"]').evaluateAll((els) => els.map((el) => ({ name: el.textContent, shown: el.clientWidth, needs: el.scrollWidth })))
      expect(links.length).toBeGreaterThan(5)
      // About 20 characters: enough to tell two products apart.
      expect(links.filter(({ shown, needs }) => shown < Math.min(needs, 160))).toEqual([])
      expect(await table.evaluate((el) => el.parentElement!.scrollWidth - el.parentElement!.clientWidth)).toBeLessThanOrEqual(0)
    })
  }

  for (const width of [768, 834, 1024]) {
    test(`filters that wrap to a second line start at the same edge at ${width} px`, async ({ page }) => {
      await at(page, width, 1000, '/products')
      const row = page.getByLabel('Search').first().locator('xpath=ancestor::*[contains(@class,"MuiStack-root")][1]')
      const edges = await row.evaluate((el) => {
        const lines = new Map<number, number>()
        for (const child of el.children) {
          const b = child.getBoundingClientRect()
          if (b.height < 20) continue
          const line = [...lines.keys()].find((y) => Math.abs(y - (b.top + b.height / 2)) < 20) ?? b.top + b.height / 2
          lines.set(line, Math.min(lines.get(line) ?? Infinity, b.left))
        }
        return [...lines.values()].map((left) => Math.round(left - el.getBoundingClientRect().left))
      })
      expect(edges.every((edge) => edge === 0)).toBe(true)
    })
  }

  test('search, filters and sort share one line on a 1280 px laptop', async ({ page }) => {
    // Less the 15 px Windows gives its scroll bar, which this Chrome hides.
    await at(page, 1265, 720, '/products')
    const search = await box(page.getByLabel('Search').first())
    const sort = await box(page.getByRole('combobox', { name: 'Sort' }))
    expect(Math.abs(search.y + search.height / 2 - sort.y - sort.height / 2)).toBeLessThanOrEqual(6)
    // The whole field, not the text box between its icon and its edge.
    const field = await box(page.getByLabel('Search').first().locator('xpath=ancestor::*[contains(@class,"MuiInputBase-root")][1]'))
    expect(field.width).toBeGreaterThanOrEqual(220)
  })

  test('the invite button is level with its field', async ({ page }) => {
    await at(page, 1024, 800, '/team')
    const field = await box(page.getByRole('main').locator('.MuiInputBase-root').first())
    const button = await box(page.getByRole('button', { name: 'Send invite', exact: true }))
    expect(Math.abs(middle(field) - middle(button))).toBeLessThanOrEqual(1)
    expect(Math.abs(field.height - button.height)).toBeLessThanOrEqual(1)
  })

  // #471: no strip on a laptop or tablet. Save sits under the form and ends where the form ends.
  for (const width of [768, 1024, 1180, 1280, 1440]) {
    for (const path of ['/store/details/contact', '/payouts']) {
      test(`Save on ${path} lines up with the form it saves at ${width} px, with no strip`, async ({ page }) => {
        await at(page, width, 900, path)
        const main = page.getByRole('main')
        await expect(main.locator('[data-sticky-footer]')).toHaveCount(0)
        const save = main.getByRole('button', { name: 'Save', exact: true })
        const form = await box(save.locator('xpath=ancestor::form[1]'))
        const button = await box(save)
        expect(Math.abs(button.x + button.width - (form.x + form.width))).toBeLessThanOrEqual(1)
        // Under the fields, inside the form.
        expect(button.y + button.height).toBeLessThanOrEqual(form.y + form.height + 1)
      })
    }
  }

  test('a store section that does not exist has one way back, not two', async ({ page }) => {
    await at(page, 1280, 800, '/store/details/nothing')
    await expect(page.getByRole('main').getByRole('link', { name: 'Back to Store details' })).toHaveCount(1)
  })

  test('the last row of the team has no second line under it', async ({ page }) => {
    await at(page, 1024, 800, '/team')
    const last = page.getByRole('table').getByRole('row').last().getByRole('cell').first()
    expect(await last.evaluate((el) => getComputedStyle(el).borderBottomWidth)).toBe('0px')
  })

  test('the import steps have numbers that can be read', async ({ page }) => {
    await at(page, 1280, 800, '/payouts')
    await openImport(page)
    const contrast = await page.locator('.MuiStepIcon-root').evaluateAll((icons) =>
      icons.map((icon) => {
        const light = (color: string) => {
          const [r, g, b] = color.match(/[\d.]+/g)!.slice(0, 3).map((v) => Number(v) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
          return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!
        }
        const text = icon.querySelector('.MuiStepIcon-text')
        if (!text) return 21
        const [a, b] = [light(getComputedStyle(text).fill), light(getComputedStyle(icon).color)].sort((x, y) => y - x)
        return (a! + 0.05) / (b! + 0.05)
      }),
    )
    expect(contrast.length).toBeGreaterThan(2)
    for (const ratio of contrast) expect(ratio).toBeGreaterThanOrEqual(4.5)
  })
})

test.describe('phones', () => {
  test.skip(({ isMobile }) => !isMobile, 'measured once, on the phone')

  for (const path of ['/store/details/contact', '/store/details/returns', '/payouts']) {
    test(`the buttons of ${path} rest at the bottom of the screen`, async ({ page }) => {
      // Taller than any of these pages needs.
      await at(page, 430, 1400, path)
      const footer = page.locator('[data-sticky-footer]')
      await expect(footer).toBeVisible()
      const tabs = page.getByRole('navigation', { name: 'Main' })
      const floor = (await tabs.isVisible()) ? (await box(tabs)).y : 1400
      const { y, height } = await box(footer)
      expect(Math.abs(y + height - floor)).toBeLessThanOrEqual(1)
    })
  }

  test('the buttons of sign-up rest just above the legal links', async ({ page }) => {
    await page.setViewportSize({ width: 430, height: 1800 })
    await page.goto('/signup')
    const footer = page.locator('[data-sticky-footer]')
    await expect(footer).toBeVisible()
    const legal = await box(page.getByRole('contentinfo'))
    expect(legal.y + legal.height).toBeCloseTo(1800, 0)
    const { y, height } = await box(footer)
    expect(Math.abs(legal.y - (y + height))).toBeLessThanOrEqual(1)
  })

  for (const width of [320, 360]) {
    test(`all the review tabs fit at ${width} px`, async ({ page }) => {
      await at(page, width, 700, '/review')
      const tabs = page.getByRole('tab')
      expect(await tabs.count()).toBe(4)
      for (const tab of await tabs.all()) {
        const b = await box(tab)
        expect(b.x).toBeGreaterThanOrEqual(0)
        expect(b.x + b.width).toBeLessThanOrEqual(width + 0.5)
        expect(await tab.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0)
      }
    })
  }

  test('the import dialog leaves most of a small phone to its steps', async ({ page }) => {
    await at(page, 360, 640, '/payouts')
    await openImport(page)
    const dialog = page.getByRole('dialog', { name: 'Bulk import' })
    const actions = dialog.locator('.MuiDialogActions-root')
    // What can be seen of the step at once: from under the title to above the buttons.
    expect((await box(actions)).y - (await box(dialog.getByTestId('import-body'))).y).toBeGreaterThanOrEqual(320)
    const buttons = actions.getByRole('button')
    for (const button of await buttons.all()) {
      const b = await box(button)
      expect(b.height).toBeGreaterThanOrEqual(44)
      expect(b.width).toBeGreaterThanOrEqual(360 - 2 * 16 - 1)
    }
  })

  test('the search field is as tall as the Filters button beside it', async ({ page }) => {
    await at(page, 390, 844, '/products')
    const button = await box(page.getByRole('button', { name: /^Filters/ }))
    const field = await box(page.getByRole('main').locator('.MuiInputBase-root').first())
    expect(field.height).toBeCloseTo(button.height, 0)
    expect(middle(field)).toBeCloseTo(middle(button), 0)
  })

  test('the logo’s hint has a line of its own on the smallest phone', async ({ page }) => {
    await at(page, 320, 700, '/brand')
    const hint = page.getByText(/square/i).filter({ visible: true }).first()
    expect((await box(hint)).width).toBeGreaterThanOrEqual(200)
  })

  test('the help address on signed-out pages can be pressed', async ({ page }) => {
    await page.setViewportSize({ width: 430, height: 900 })
    await page.goto('/login')
    const link = page.getByRole('banner').getByRole('link', { name: 'partners@shazlo.store' })
    await expect(link).toHaveAttribute('href', 'mailto:partners@shazlo.store')
    expect((await box(link)).height).toBeGreaterThanOrEqual(24)
  })
})
