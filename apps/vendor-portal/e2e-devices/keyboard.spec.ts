import { expect } from '@playwright/test'
import { onAndroid } from '../../../test/devices/matrix'
import { test } from '../../../test/devices/test'
import { DEMO, signIn } from '../e2e/support'

// Only a real phone has an on-screen keyboard: the emulated ones never open one.
test.skip(!onAndroid, 'needs a real on-screen keyboard')

test('Save stays above the on-screen keyboard, and works from there', async ({ page }) => {
  await signIn(page, '/payouts')
  await page.getByRole('radio', { name: 'UPI ID' }).check()
  await page.getByRole('textbox', { name: 'UPI ID' }).fill('kalkistudio@okhdfcbank')
  const password = page.getByLabel('Your Shazlo password')
  await password.click()
  await password.fill(DEMO.password)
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

  // Pressed where it is drawn: Playwright's own click looks for it in the page as if nothing had moved.
  const at = await save.evaluate((button) => {
    const { left, top, width, height } = button.getBoundingClientRect()
    const view = window.visualViewport!
    return { x: left + width / 2 - view.offsetLeft, y: top + height / 2 - view.offsetTop }
  })
  await page.mouse.click(at.x, at.y)
  await expect(page.getByText('Payouts saved')).toBeVisible()
})
