import { expect, test, type Locator, type Page } from '@playwright/test'
import { createAdmin } from './support/identity'
import { uniqueEmail } from './support/env'
import { CHANGE_PASSWORD_HEADING, HOME_HEADING, SIGN_IN_HEADING, sidebar, signInFirstTime, signOutFromSidebar, submitSignIn } from './support/shell'

const CHOSEN = 'e2e invited passphrase 9164'
const CHOSEN_AFTER_RESET = 'e2e second passphrase 2587'

/** A temporary password shown after a create or a reset (screens/admins/shared.tsx, CopyRow). */
const shownPassword = (dialog: Locator) => dialog.getByText('Temporary password', { exact: true }).locator('xpath=following-sibling::p')

/** Signs in with a temporary password, chooses another, and ends on Home. */
async function takeOver(page: Page, email: string, temporary: string, chosen: string): Promise<void> {
  await page.goto('/sign-in')
  await submitSignIn(page, email, temporary)
  await expect(page.getByRole('heading', { level: 1, name: CHANGE_PASSWORD_HEADING })).toBeVisible()
  await page.getByLabel('Temporary password', { exact: true }).fill(temporary)
  await page.getByLabel('New password', { exact: true }).fill(chosen)
  await page.getByLabel('Confirm new password', { exact: true }).fill(chosen)
  await page.getByRole('button', { name: 'Save password and continue' }).click()
  await expect(page.getByRole('heading', { level: 1, name: /^Good (morning|afternoon|evening), / })).toBeVisible()
}

async function openRowAction(page: Page, name: string, action: string): Promise<Locator> {
  await page.getByRole('button', { name: `Actions for ${name}` }).click()
  await page.getByRole('menuitem', { name: action }).click()
  return page.getByRole('dialog')
}

test.describe('admin management', () => {
  test('a super admin invites, edits, renames, resets and deactivates an admin, who signs in with each temporary password', async ({ page, browser, request }) => {
    test.setTimeout(150_000)
    const boss = await createAdmin(request, 'manager', ['super_admin'])
    await signInFirstTime(page, boss)
    await expect(page.getByRole('heading', { level: 1, name: HOME_HEADING })).toBeVisible()
    await sidebar(page).getByRole('link', { name: 'Admins & roles' }).click()

    // Invite, through the dialog.
    const email = uniqueEmail('invited')
    const name = `Invited ${email.split('@')[0]}`
    await page.getByRole('button', { name: 'Invite admin' }).click()
    const invite = page.getByRole('dialog')
    await invite.getByLabel('Name', { exact: true }).fill(name)
    await invite.getByLabel('Work email').fill(email)
    await invite.getByRole('checkbox', { name: 'Vendor reviewer' }).check()
    const temporary = await invite.getByLabel('Temporary password', { exact: true }).inputValue()
    await invite.getByRole('button', { name: 'Create admin' }).click()
    await expect(shownPassword(invite)).toHaveText(temporary)
    await invite.getByRole('button', { name: 'Done' }).click()
    await page.getByLabel('Search name or email').fill(email)
    const row = page.getByRole('row').filter({ hasText: email })
    await expect(row).toContainText('Vendor reviewer')
    await expect(row).toContainText('Invited · password not set')

    // The invited admin takes over, stays signed in across a reload, and signs out.
    const context = await browser.newContext()
    const invited = await context.newPage()
    await takeOver(invited, email, temporary, CHOSEN)
    await invited.reload()
    await expect(invited.getByRole('heading', { level: 1, name: /^Good (morning|afternoon|evening), Invited$/ })).toBeVisible()
    await signOutFromSidebar(invited)
    await expect(invited.getByRole('heading', { level: 1, name: SIGN_IN_HEADING })).toBeVisible()

    // Edit roles.
    const edit = await openRowAction(page, name, 'Edit roles')
    await edit.getByRole('checkbox', { name: 'Super admin' }).check()
    await edit.getByRole('button', { name: 'Save roles' }).click()
    await expect(edit).toBeHidden()
    await expect(row).toContainText('Super admin')
    // The refreshed row also shows that they have set their own password.
    await expect(row).toContainText('Active')
    await expect(row).not.toContainText('password not set')

    // Correct the name. The later steps keep using the row, found by email.
    const renamed = `${name} Rao`
    const rename = await openRowAction(page, name, 'Change name')
    await rename.getByRole('textbox', { name: 'Name' }).fill(renamed)
    await rename.getByRole('button', { name: 'Save name' }).click()
    await expect(rename).toBeHidden()
    await expect(row).toContainText(renamed)

    // Reset the password: the old one stops working and the new one must be changed.
    const reset = await openRowAction(page, renamed, 'Reset password')
    await reset.getByRole('button', { name: 'Reset password' }).click()
    const second = (await shownPassword(reset).innerText()).trim()
    await reset.getByRole('button', { name: 'Done' }).click()
    await invited.goto('/sign-in')
    await submitSignIn(invited, email, CHOSEN)
    await expect(invited.getByRole('alert')).toBeVisible()
    await takeOver(invited, email, second, CHOSEN_AFTER_RESET)
    await signOutFromSidebar(invited)

    // Deactivate: they can no longer sign in.
    const deactivate = await openRowAction(page, renamed, 'Deactivate')
    await deactivate.getByRole('button', { name: 'Deactivate' }).click()
    await expect(deactivate).toBeHidden()
    await expect(row).toHaveCount(0)
    // No row is also what a list still loading looks like: the Deactivated filter must show them.
    await page.getByRole('combobox', { name: 'Status' }).click()
    await page.getByRole('option', { name: 'Deactivated' }).click()
    await expect(row).toContainText('Deactivated')
    await invited.goto('/sign-in')
    await submitSignIn(invited, email, CHOSEN_AFTER_RESET)
    await expect(invited.getByRole('alert')).toBeVisible()
    await expect(invited.getByRole('heading', { level: 1, name: SIGN_IN_HEADING })).toBeVisible()
    await context.close()
  })
})
