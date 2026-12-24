import { expect, type Frame, type Page, type TestInfo } from '@playwright/test'
import { layoutIssues } from '../../../test/devices/layout'
import { deviceNamed } from '../../../test/devices/matrix'
import { report } from '../../../test/devices/report'
import { test } from '../../../test/devices/test'
import { VENDORS } from '../e2e/support/env'
import { moduleFrame, moduleIframe, submitSignIn } from '../e2e/support/shell'
import { expectAccessible } from '../e2e/support/work'
import { DEMO_ADMIN } from '../src/mocks/identity'

// Every Shazlo One screen and every page of the Vendors module on every device in
// test/devices/matrix.ts, on the demo data: it opens, nothing is covered, cut off, crooked or too
// small to press, in the shell or in the module's frame, and there is a way to somewhere else.

const shellScreens = [
  { name: 'home', path: '/', heading: /^Good (morning|afternoon|evening)/ },
  { name: 'admins and roles', path: '/admins', heading: 'Admins & roles' },
  { name: 'change password', path: '/change-password', heading: /password/i },
  { name: 'not found', path: '/nowhere', heading: /./ },
]

const moduleScreens = [
  { name: 'dashboard', path: '/dashboard' },
  { name: 'review queue', path: '/queue' },
  { name: 'vendor list', path: '/vendors' },
  { name: 'publishing', path: '/publishing' },
  { name: 'a product review', path: '/queue', open: 'a[href*="/review/product/"]' },
  { name: 'a brand page review', path: '/queue', open: 'a[href*="/review/brand/"]' },
  { name: 'a vendor', path: '/vendors', open: 'a[href*="/vendors/"]' },
]

async function still(target: Page | Frame) {
  await target.evaluate(() => document.fonts.ready.then(() => undefined))
  await target.waitForFunction(() => document.getAnimations().every((animation) => animation.playState !== 'running'))
}

async function expectSoundLayout(page: Page, testInfo: TestInfo, frame?: Frame) {
  const { touch, ios } = deviceNamed(testInfo.project.name)
  const options = { touch, iosZoom: ios }
  await still(page)
  const screen = await page.screenshot()
  const issues = (await layoutIssues(page, options)).map((issue) => ({ ...issue, target: `shell ${issue.target}` }))
  if (frame) {
    await still(frame)
    issues.push(...(await layoutIssues(frame, options)))
  }
  await report(testInfo, 'one', issues, screen)
}

async function signIn(page: Page) {
  await page.goto('/sign-in')
  await submitSignIn(page, DEMO_ADMIN.email, DEMO_ADMIN.password)
  await expect(page.getByRole('heading', { level: 1, name: /^Good/ })).toBeVisible()
}

test('sign in', async ({ page }, testInfo) => {
  await page.goto('/sign-in')
  await expect(page.getByRole('heading', { level: 1, name: 'Sign in to Shazlo One' })).toBeVisible()
  await expectSoundLayout(page, testInfo)
  await expectAccessible(page, testInfo, 'sign in')
})

for (const screen of shellScreens) {
  test(screen.name, async ({ page }, testInfo) => {
    await signIn(page)
    if (screen.path !== '/') await page.goto(screen.path)
    await expect(page.getByRole('heading', { name: screen.heading }).first()).toBeVisible()
    await expectSoundLayout(page, testInfo)
    await expectAccessible(page, testInfo, screen.name)
    const ways = page.getByRole('navigation').getByRole('link').or(page.getByRole('link', { name: /back|home/i })).or(page.getByRole('button', { name: /menu|navigation/i }))
    await expect(ways.filter({ visible: true }).first()).toBeVisible()
  })
}

for (const screen of moduleScreens) {
  test(`vendors: ${screen.name}`, async ({ page }, testInfo) => {
    await signIn(page)
    await page.goto(`${VENDORS.basePath}${screen.path}`)
    const inFrame = moduleFrame(page)
    await expect(inFrame.getByRole('heading').first()).toBeVisible()
    if (screen.open) {
      await inFrame.locator(screen.open).filter({ visible: true }).first().click()
      await expect(page).not.toHaveURL(new RegExp(`${screen.path}$`))
      await expect(inFrame.getByRole('heading').first()).toBeVisible()
    }
    await expect(inFrame.locator('[aria-busy="true"]')).toHaveCount(0)
    const frame = await (await moduleIframe(page).elementHandle())!.contentFrame()
    await expectSoundLayout(page, testInfo, frame!)
    await expectAccessible(page, testInfo, screen.name)
  })
}
