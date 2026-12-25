import { expect, type Page, type TestInfo } from '@playwright/test'
import { layoutIssues } from '../../../test/devices/layout'
import { deviceNamed } from '../../../test/devices/matrix'
import { report } from '../../../test/devices/report'
import { test } from '../../../test/devices/test'
import { DEMO, expectAccessible, freezeTime, savePayout, settle, signIn } from '../e2e/support'
import { signUpPages, signUpSteps, signUpTo } from '../e2e/signUp'
import { signedIn, signedOut } from './screens'

// Every seller screen on every device in test/devices/matrix.ts, in demo mode: it opens, nothing is
// covered, cut off, crooked or too small to press, and there is a way to somewhere else.

async function still(page: Page) {
  await settle(page)
  // Dialogs and phone steps fade in; a moving box measures wrong.
  await page.waitForFunction(() => document.getAnimations().every((animation) => animation.playState !== 'running'))
}

async function expectSoundLayout(page: Page, testInfo: TestInfo) {
  const { touch, ios } = deviceNamed(testInfo.project.name)
  await still(page)
  const screen = await page.screenshot()
  await report(testInfo, 'portal', await layoutIssues(page, { touch, iosZoom: ios }), screen)
}

for (const screen of signedOut) {
  test(`${screen.name}`, async ({ page }, testInfo) => {
    await freezeTime(page)
    await page.goto(screen.path)
    await expect(page.getByRole('heading', { level: 1, name: screen.heading })).toBeVisible()
    await expectSoundLayout(page, testInfo)
    await expectAccessible(page, testInfo)
  })
}

// safaridriver loses the third letter of an address it types: is it the driver, or would a person lose it too?
test('sign in: typing as fast as the browser takes it loses no letter', async ({ page }) => {
  await page.goto('/login')
  for (const [field, text] of [
    [page.getByLabel('Work email'), DEMO.email],
    [page.getByLabel('Password', { exact: true }), DEMO.password],
  ] as const) {
    await field.pressSequentially(text)
    await expect(field).toHaveValue(text)
  }
})

// Each page of the application: as it opens, then with every field it can ask for and every mistake shown.
for (const title of signUpPages) {
  test(`apply: ${title}`, async ({ page }, testInfo) => {
    // Up to seven pages to fill in before this one.
    test.slow()
    const { touch, ios } = deviceNamed(testInfo.project.name)
    await freezeTime(page)
    await page.goto('/signup')
    await signUpTo(page, title)
    await still(page)
    const opened = await layoutIssues(page, { touch, iosZoom: ios })
    await expectAccessible(page, testInfo)
    const step = signUpSteps.find((one) => one.title === title)
    if (step) {
      await step.most?.(page)
      await page.getByRole('button', { name: 'Continue' }).click()
      await expect(page.getByRole('heading', { name: 'Some answers need fixing' })).toBeVisible()
      await still(page)
      await expectAccessible(page, testInfo)
    }
    const screen = await page.screenshot()
    await report(testInfo, 'portal', [...opened, ...(step ? await layoutIssues(page, { touch, iosZoom: ios }) : [])], screen)
    await expect(page.getByRole('button', { name: 'Back' }).or(page.getByRole('link', { name: 'Back' })).first()).toBeVisible()
  })
}

for (const screen of signedIn) {
  test(`${screen.name}`, async ({ page }, testInfo) => {
    await signIn(page, screen.path)
    await expect(page.getByRole('heading', { name: screen.heading }).first()).toBeVisible()
    await expectSoundLayout(page, testInfo)
    await expectAccessible(page, testInfo)
    // A way out of every screen: the tab bar, the side navigation or a Back link.
    const ways = page.getByRole('navigation').getByRole('link').or(page.getByRole('link', { name: /^Back/ }))
    await expect(ways.filter({ visible: true }).first()).toBeVisible()
  })
}

test('product editor', async ({ page }, testInfo) => {
  await signIn(page, '/products')
  await page.getByRole('link', { name: /Ajrakh Block-Print Kurta/ }).first().click()
  await expect(page.getByRole('heading', { name: /^(Ajrakh Block-Print Kurta|Photos)$/ }).first()).toBeVisible()
  await expectSoundLayout(page, testInfo)
  await expectAccessible(page, testInfo)
})

test('bulk import', async ({ page }, testInfo) => {
  await signIn(page, '/payouts')
  await savePayout(page)
  const back = page.getByRole('banner').getByRole('link', { name: /^Back/ })
  if (await back.isVisible()) await back.click()
  await page.getByRole('link', { name: /^Products/ }).first().click()
  await page.getByRole('main').getByRole('link', { name: 'Bulk import' }).click()
  await expect(page.getByRole('dialog', { name: 'Bulk import' })).toBeVisible()
  await expectSoundLayout(page, testInfo)
  await expectAccessible(page, testInfo)
})
