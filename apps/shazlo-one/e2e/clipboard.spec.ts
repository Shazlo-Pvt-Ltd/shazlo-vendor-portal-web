import { expect, test } from '@playwright/test'
import { E2E } from './support/env'
import { startEvilSite } from './support/evil'
import { moduleIframe } from './support/shell'
import { openModule, seedWork, signInReviewer } from './support/work'

// The one browser feature a module gets (ADR 0001 §5): the Vendors module may write to the clipboard.
// Only a real browser enforces the frame's permissions policy, so this is checked here.
test('Copy payload puts the payload on the clipboard, and the module cannot read it back', async ({ page, context, request }) => {
  const work = seedWork()
  // Headless Chromium refuses every clipboard write until the browser's own permission is given to the
  // page's origin (a desktop Chrome allows it on a click). The frame's permissions policy still applies.
  await context.grantPermissions(['clipboard-write'], { origin: E2E.shellUrl })
  const reviewer = await signInReviewer(page, request, 'clipboard')
  const frame = await openModule(page, `/publishing?status=failed&event=${work.failed_event_id}`)
  await frame.getByRole('button', { name: 'Copy payload' }).click()
  await expect(page.getByRole('status').filter({ hasText: 'Payload copied' })).toBeVisible()

  // Read it from a page that is neither the shell nor a module: both of those refuse reading.
  const site = await startEvilSite()
  try {
    site.page('/', '<!doctype html><title>reader</title>')
    await context.grantPermissions(['clipboard-read'], { origin: site.origin })
    const reader = await context.newPage()
    await reader.goto(`${site.origin}/`)
    const copied = await reader.evaluate(() => navigator.clipboard.readText())
    const { payload } = await reviewer.read<{ payload: unknown }>(`/outbox/${work.failed_event_id}`)
    expect(JSON.parse(copied)).toEqual(payload)
    await reader.close()
  } finally {
    await site.close()
  }

  // Even with the browser's own permission to read, the frame may not.
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: E2E.shellUrl })
  await page.bringToFront()
  const module = await (await moduleIframe(page).elementHandle())!.contentFrame()
  const read = await module!.evaluate(() => navigator.clipboard.readText().then(() => 'read', (error: Error) => error.name))
  expect(read).toBe('NotAllowedError')
})
