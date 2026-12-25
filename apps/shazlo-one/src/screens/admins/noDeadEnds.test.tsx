import { screen, waitFor, within } from '@testing-library/react'
import type { UserEvent } from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { describe, expect, it, onTestFinished } from 'vitest'
import { ADMIN_ID } from '../../mocks/identity'
import { renderShell } from '../../test/render'
import { server } from '../../test/server'

// Admins & roles when the network is slow or fails: a dialog waits for the answer it asked for (a new
// temporary password is shown once, here), and a list that did not load says so.

const failed = () => HttpResponse.json({ error: { code: 'bad_request', message: 'Down', request_id: 'r' } }, { status: 400 })

describe('the roles, with more admins than one page holds', () => {
  it('count everyone active, not the first page', async () => {
    const { user, identityDb } = await renderShell({ route: '/' })
    const reviewer = identityDb.admins.find((a) => a.roles.includes('vendor_reviewer') && a.is_active)!
    const already = identityDb.admins.filter((a) => a.is_active && a.roles.includes('vendor_reviewer')).length
    for (let i = 0; i < 70; i++) identityDb.admins.push({ ...reviewer, id: `00000000-0000-4000-8000-0000000a${String(i).padStart(4, '0')}`, email: `r${i}@shazlo.store`, display_name: `Reviewer ${i}` })
    await user.click((await screen.findAllByRole('link', { name: /Admins/ }))[0]!)
    const roles = await screen.findByRole('region', { name: 'Roles' })
    await waitFor(() => expect(within(roles).getAllByRole('listitem')[1]).toHaveTextContent(`Vendor reviewer`))
    await waitFor(() => expect(within(roles).getAllByRole('listitem')[1]).toHaveTextContent(`${already + 70} active people`))
    expect(within(roles).getAllByRole('listitem')[0]).toHaveTextContent('1 active person')
  })
})

async function openAdmins() {
  const view = await renderShell({ route: '/admins' })
  await screen.findByRole('cell', { name: /Naman Sinha/ })
  return view
}

const rowOf = (name: string) => within(screen.getByRole('table', { name: 'Admins' })).getByText(name).closest('tr') as HTMLElement
async function menu(user: UserEvent, name: string, item: string) {
  await user.click(within(rowOf(name)).getByRole('button', { name: `Actions for ${name}` }))
  await user.click(await screen.findByRole('menuitem', { name: new RegExp(`^${item}`) }))
}

/** Holds the requests to `path` until released, then lets the mock answer them. */
function hold(method: 'post' | 'patch', path: string) {
  let release = () => {}
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  server.use(http[method](path, async () => {
    await gate
  }))
  onTestFinished(() => release())
  return () => release()
}

async function cannotBeLeft(user: UserEvent, dialog: HTMLElement) {
  expect(within(dialog).getByRole('button', { name: 'Cancel' })).toBeDisabled()
  await user.keyboard('{Escape}')
  // The backdrop, as a click beside the dialog.
  await user.click(dialog.closest('.MuiDialog-container') as HTMLElement)
  await new Promise((resolve) => setTimeout(resolve, 400))
  expect(dialog).toBeInTheDocument()
}

describe('a dialog waits for its answer', () => {
  it('shows the new temporary password however the admin tries to leave meanwhile', async () => {
    const release = hold('post', '*/v1/admins/:id/reset-password')
    const { user, identityDb } = await openAdmins()
    await menu(user, 'Rahul Desai', 'Reset password')
    const dialog = await screen.findByRole('dialog', { name: "Reset Rahul's password?" })
    await user.click(within(dialog).getByRole('button', { name: 'Reset password' }))
    await cannotBeLeft(user, dialog)
    release()
    expect(await screen.findByRole('heading', { name: 'Send Rahul the new temporary password' })).toBeInTheDocument()
    expect(screen.getByRole('dialog')).toHaveTextContent(identityDb.admins.find((a) => a.id === ADMIN_ID.rahul)!.password)
    // Answered: it closes again.
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('shows a new admin’s temporary password too', async () => {
    const release = hold('post', '*/v1/admins')
    const { user } = await openAdmins()
    await user.click(screen.getByRole('button', { name: 'Invite admin' }))
    const dialog = await screen.findByRole('dialog', { name: 'Invite an admin' })
    await user.type(within(dialog).getByRole('textbox', { name: 'Name' }), 'Asha Rao')
    await user.type(within(dialog).getByRole('textbox', { name: 'Work email' }), 'asha@shazlo.store')
    await user.click(await within(dialog).findByRole('checkbox', { name: 'Vendor reviewer' }))
    await user.click(within(dialog).getByRole('button', { name: 'Create admin' }))
    await cannotBeLeft(user, dialog)
    release()
    expect(await screen.findByRole('heading', { name: 'Send Asha these details' })).toBeInTheDocument()
  })

  it.each([
    ['Edit roles', 'Edit roles for Priya Mehta', 'Save roles'],
    ['Deactivate', 'Deactivate Priya Mehta?', 'Deactivate'],
  ])('%s stays until it is done, and can be left after a refusal', async (item, title, submit) => {
    const release = hold('patch', '*/v1/admins/:id')
    const { user } = await openAdmins()
    await menu(user, 'Priya Mehta', item)
    const dialog = await screen.findByRole('dialog', { name: title })
    if (item === 'Edit roles') await within(dialog).findByRole('checkbox', { name: 'Vendor reviewer' })
    server.use(http.patch('*/v1/admins/:id', failed, { once: true }))
    await user.click(within(dialog).getByRole('button', { name: submit }))
    expect(await within(dialog).findByRole('alert')).toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toBeEnabled()

    await user.click(within(dialog).getByRole('button', { name: submit }))
    await cannotBeLeft(user, dialog)
    release()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })
})

describe('a list that did not load says so', () => {
  it('does not show the last filter’s admins under a new filter that failed', async () => {
    const { user } = await openAdmins()
    server.use(http.get('*/v1/admins', ({ request }) => (new URL(request.url).searchParams.get('role') ? failed() : undefined)))
    await user.click(screen.getByRole('combobox', { name: 'Role' }))
    await user.click(await screen.findByRole('option', { name: 'Super admin' }))
    expect(await screen.findByText('Admins did not load')).toBeInTheDocument()
    expect(screen.queryByRole('cell', { name: /Priya Mehta/ })).toBeNull()
    server.resetHandlers()
    await user.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByRole('cell', { name: /Naman Sinha/ })).toBeInTheDocument()
    expect(screen.queryByText('Admins did not load')).toBeNull()
  })

  it('offers Try again for the roles, on the page and in the dialog', async () => {
    server.use(http.get('*/v1/roles', failed))
    const { user } = await openAdmins()
    expect(await screen.findByText('Roles did not load')).toBeInTheDocument()
    expect(screen.queryByRole('status', { name: 'Loading roles' })).toBeNull()

    await user.click(screen.getByRole('button', { name: 'Invite admin' }))
    const dialog = await screen.findByRole('dialog', { name: 'Invite an admin' })
    expect(within(dialog).getByText('Roles did not load')).toBeInTheDocument()
    server.resetHandlers()
    await user.click(within(dialog).getByRole('button', { name: 'Try again' }))
    expect(await within(dialog).findByRole('checkbox', { name: 'Vendor reviewer' })).toBeInTheDocument()
  })
})
