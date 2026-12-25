import { expect, test, type FrameLocator, type Locator, type Page } from '@playwright/test'
import { DEMO_ADMIN } from '../src/mocks/identity'

// What test/devices/layout.ts cannot know is wrong: the module's edges against the shell's, tables
// that scroll sideways when there is room not to, and small things beside each other that are not
// level. Measured in the browser at the widths where they were off, in Chrome: once by touch, once not.
test.setTimeout(150_000)

const box = async (locator: Locator) => (await locator.boundingBox())!
const middle = (b: { y: number; height: number }) => b.y + b.height / 2

async function signIn(page: Page, width: number, height: number, path: string) {
  await page.setViewportSize({ width, height })
  await page.goto('/sign-in')
  await page.getByLabel('Work email').fill(DEMO_ADMIN.email)
  await page.getByLabel('Password', { exact: true }).fill(DEMO_ADMIN.password)
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  await expect(page.getByRole('heading', { level: 1, name: /^Good/ })).toBeVisible()
  await page.goto(path)
}

/** Opens a page of the Vendors module and waits until its data is drawn. */
async function at(page: Page, width: number, height: number, path: string): Promise<FrameLocator> {
  await signIn(page, width, height, `/vendors${path}`)
  const frame = page.frameLocator('iframe[title="Vendors"]')
  await ready(frame)
  return frame
}

async function ready(frame: FrameLocator) {
  await expect(frame.getByRole('heading', { level: 1 }).first()).toBeVisible()
  await expect(frame.locator('.MuiSkeleton-root, [aria-busy="true"]')).toHaveCount(0)
}

/** Opens the first product waiting for review. */
async function openProduct(page: Page, width: number, height: number): Promise<FrameLocator> {
  const frame = await at(page, width, height, '/queue')
  await frame.locator('a[href*="/review/product/"]').first().click()
  await expect(page).toHaveURL(/\/review\/product\//)
  await ready(frame)
  return frame
}

/** Measures the open page at each width, once it has settled there. */
async function eachWidth<T>(page: Page, widths: number[], measure: (width: number) => Promise<T>): Promise<T[]> {
  const results: T[] = []
  for (const width of widths) {
    await page.setViewportSize({ width, height: 900 })
    // Tabs and media queries answer a resize over the next frames.
    await page.waitForTimeout(300)
    results.push(await measure(width))
  }
  return results
}

test.describe('laptops and tablets', () => {
  test.skip(({ isMobile }) => isMobile, 'measured once, on the laptop')

  test('the module’s pages in the top bar stay where they are when one of them is opened', async ({ page }) => {
    await at(page, 1280, 720, '/dashboard')
    const links = page.getByRole('navigation', { name: 'Vendors pages' }).getByRole('link')
    const places = async () => (await Promise.all((await links.all()).map(box))).map((b) => [Math.round(b.x), Math.round(b.width)])
    const before = await places()
    expect(before).toHaveLength(3)
    await links.first().click()
    await expect(links.first()).toHaveAttribute('aria-current', 'page')
    expect(await places()).toEqual(before)
  })

  test('a module page starts where a page of the shell does', async ({ page }) => {
    const widths = [640, 820, 1024, 1366, 1920]
    await signIn(page, 1280, 900, '/admins')
    const heading = page.getByRole('heading', { level: 1, name: 'Admins & roles' })
    await expect(heading).toBeVisible()
    const shell = await eachWidth(page, widths, () => box(heading))
    await page.goto('/vendors/queue')
    const frame = page.frameLocator('iframe[title="Vendors"]')
    await ready(frame)
    const module = await eachWidth(page, widths, async () => {
      await ready(frame)
      const row = await box(page.getByRole('navigation', { name: 'Vendors pages' }))
      const { x, y } = await box(frame.getByRole('heading', { level: 1 }))
      // The shell's bar has one more row inside a module.
      return { x, y: y - row.height }
    })
    for (const [i, width] of widths.entries()) {
      expect.soft(Math.abs(shell[i]!.x - module[i]!.x), `left edge at ${width} px`).toBeLessThanOrEqual(1)
      expect.soft(Math.abs(shell[i]!.y - module[i]!.y), `top at ${width} px`).toBeLessThanOrEqual(4)
    }
  })

  for (const [name, path] of [['review queue', '/queue'], ['vendor list', '/vendors'], ['publishing page', '/publishing']] as const) {
    test(`the ${name} has room for names on every laptop, and does not scroll sideways`, async ({ page }) => {
      const frame = await at(page, 1280, 800, path)
      await eachWidth(page, [1024, 1160, 1200, 1256, 1280, 1366], async (width) => {
        await ready(frame)
        const hidden = await frame.locator('.MuiTableContainer-root').evaluateAll((els) => els.map((el) => el.scrollWidth - el.clientWidth))
        expect.soft(hidden.filter((px) => px > 0), `table wider than its card at ${width} px`).toEqual([])
        const names = await frame.locator('a[data-stretch]').evaluateAll((els) => els.map((el) => ({ name: el.textContent, shown: el.clientWidth, needs: el.scrollWidth })))
        expect.soft(names.filter(({ shown, needs }) => shown < Math.min(needs, 160)), `names cut short at ${width} px`).toEqual([])
      })
    })
  }

  test('the reviewer’s ticks are level with what they tick', async ({ page }) => {
    const frame = await openProduct(page, 1280, 900)
    const off = await frame.locator('.MuiFormControlLabel-root:has(.MuiCheckbox-root)').evaluateAll((labels) =>
      labels.map((label) => {
        const tick = label.querySelector('svg')!.getBoundingClientRect()
        const words = document.createRange()
        words.selectNodeContents(label.querySelector('.MuiFormControlLabel-label')!)
        const line = words.getClientRects()[0]!
        return Math.abs(tick.top + tick.height / 2 - (line.top + line.height / 2))
      }),
    )
    expect(off.length).toBeGreaterThan(3)
    expect(Math.max(...off)).toBeLessThanOrEqual(1.5)
  })
})

test.describe('phones', () => {
  test.skip(({ isMobile }) => !isMobile, 'measured once, on the phone')

  const widths = [320, 360, 412]

  test('the first tab starts at the page’s edge', async ({ page }) => {
    const frame = await at(page, 412, 800, '/queue')
    await eachWidth(page, widths, async (width) => {
      const heading = await box(frame.getByRole('heading', { level: 1 }))
      const tab = await box(frame.getByRole('tab').first())
      expect.soft(Math.abs(tab.x - heading.x), `at ${width} px`).toBeLessThanOrEqual(1)
    })
  })

  // An arrow that takes room when it appears makes the row narrower, and a row that changes width goes
  // back to its chosen tab: the arrow goes, the row widens, and so on for ever.
  test('a row of tabs stays where a swipe leaves it, with every tab in reach', async ({ page }) => {
    const frame = await at(page, 412, 800, '/vendors')
    const row = frame.getByRole('tablist')
    const scroller = row.locator('xpath=..')
    // The counts arrive after the names, and a row whose tabs change width goes back to its chosen tab.
    await expect(row.getByRole('tab').last()).toHaveText(/\d$/)
    await scroller.evaluate(async (el) => {
      for (let still = 0, width = 0; still < 20; ) {
        await new Promise(requestAnimationFrame)
        still = el.scrollWidth === width ? still + 1 : 0
        width = el.scrollWidth
      }
    })
    const end = await scroller.evaluate((el) => el.scrollWidth - el.clientWidth)
    expect(end).toBeGreaterThan(0)
    for (const to of [30, Math.round(end / 2), end]) {
      await scroller.evaluate((el, left) => el.scrollTo({ left, behavior: 'instant' }), to)
      const seen = await scroller.evaluate(async (el) => {
        const places = new Set<string>()
        for (let frames = 0; frames < 45; frames++) {
          await new Promise(requestAnimationFrame)
          places.add(`${Math.round(el.scrollLeft)} in ${el.clientWidth}`)
        }
        return [...places]
      })
      expect.soft(seen, `swiped to ${to}`).toHaveLength(1)
      expect.soft(Number.parseInt(seen.at(-1)!, 10), `swiped to ${to}`).toBeGreaterThanOrEqual(to - 1)
    }
    // Under neither arrow: a chosen tab can be read whole.
    for (const tab of await row.getByRole('tab').all()) {
      await tab.click()
      await expect(tab).toHaveAttribute('aria-selected', 'true')
      await expect
        .poll(() => tab.evaluate((el) => {
          const { left, right, top, height } = el.getBoundingClientRect()
          return [left + 4, right - 4].every((x) => el.contains(document.elementFromPoint(x, top + height / 2)))
        }), { message: (await tab.textContent()) ?? '' })
        .toBe(true)
    }
  })

  test('the vendor filters fill their row, and the sort says all of its name', async ({ page }) => {
    const frame = await at(page, 412, 800, '/vendors')
    const field = (inside: Locator) => inside.locator('xpath=ancestor::*[contains(@class,"MuiInputBase-root")][1]')
    await eachWidth(page, widths, async (width) => {
      const search = await box(field(frame.getByRole('textbox', { name: /^Search/ })))
      const select = frame.locator('.MuiSelect-select').last()
      const sort = await box(field(select))
      const text = await select.evaluate((el) => ({ shown: el.clientWidth, needs: el.scrollWidth }))
      expect.soft(text.shown, `at ${width} px`).toBeGreaterThanOrEqual(text.needs)
      expect.soft(Math.abs(search.x + search.width - (sort.x + sort.width)), `at ${width} px`).toBeLessThanOrEqual(1)
    })
  })

  test('the module’s pages all fit in their row, or show there is more', async ({ page }) => {
    await at(page, 412, 800, '/dashboard')
    const row = page.getByRole('navigation', { name: 'Vendors pages' })
    await eachWidth(page, widths, async (width) => {
      const barely = await row.evaluate((nav) => {
        const edge = nav.getBoundingClientRect().right
        return [...nav.querySelectorAll('a')].filter((a) => a.getBoundingClientRect().right > edge + 0.5 && a.getBoundingClientRect().left > edge - 24).map((a) => a.textContent)
      })
      expect.soft(barely, `at ${width} px`).toEqual([])
    })
  })

  test('a vendor card’s menu button and arrow are level', async ({ page }) => {
    const frame = await at(page, 412, 800, '/vendors')
    const card = frame.getByRole('listitem').filter({ has: page.locator('button') }).first()
    const menu = await box(card.getByRole('button'))
    const arrow = await box(card.locator('[data-chevron]').first())
    expect(Math.abs(middle(menu) - middle(arrow))).toBeLessThanOrEqual(1)
  })
})
