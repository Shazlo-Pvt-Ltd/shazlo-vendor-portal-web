import { act, screen, waitFor, within } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { renderShell } from '../test/render'
import { ADMIN_ID, DEMO_ADMIN } from '../mocks/identity'
import { server } from '../test/server'

const NOW = new Date('2026-11-09T14:00:00+05:30')
const TEMP = 'welcome-sneha-01'
const NEW = 'indigo-loom-2026'

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
})
afterEach(() => {
  vi.useRealTimers()
})

async function open() {
  const view = await renderShell({ route: '/', as: 'sneha' })
  await screen.findByRole('heading', { level: 1, name: 'Choose your own password' })
  return view
}

const field = (label: string) => screen.getByLabelText(label, { selector: 'input' })
const rule = (text: string) => within(screen.getByRole('list', { name: 'Password rules' })).getByText(text).closest('li')!

describe('Change password', () => {
  it('opens after signing in with a temporary password, on its own page', async () => {
    const { router } = await open()
    expect(router.state.location.pathname).toBe('/change-password')
    expect(screen.getByText(/Welcome, Sneha\. You signed in with a temporary password/)).toBeInTheDocument()
    expect(screen.queryByRole('navigation', { name: 'Shazlo One sections' })).toBeNull()
    // The new wordmark in navy on the light page, with no colour filter on it.
    const logo = screen.getByRole('img', { name: /Shazlo/ })
    expect(logo).toHaveAttribute('data-tone', 'navy')
    expect(getComputedStyle(logo.parentElement!).filter).toMatch(/^(none)?$/)
  })

  it('ticks the rules off as the new password is typed', async () => {
    const { user } = await open()
    expect(rule('At least 12 characters')).toHaveTextContent('not yet')
    expect(rule('Different from the temporary password')).toHaveTextContent('not yet')
    await user.type(field('Temporary password'), TEMP)
    await user.type(field('New password'), 'short')
    expect(rule('At least 12 characters')).toHaveTextContent('not yet')
    expect(rule('Different from the temporary password')).toHaveTextContent('done')
    await user.clear(field('New password'))
    await user.type(field('New password'), TEMP)
    expect(rule('At least 12 characters')).toHaveTextContent('done')
    expect(rule('Different from the temporary password')).toHaveTextContent('not yet')
    await user.clear(field('New password'))
    await user.type(field('New password'), NEW)
    expect(rule('At least 12 characters')).toHaveTextContent('done')
    expect(rule('Different from the temporary password')).toHaveTextContent('done')
    expect(screen.getByText('2 of 2 password rules met')).toBeInTheDocument()
  })

  it('saves the new password and lands on Home', async () => {
    const { user, router, identityDb } = await open()
    await user.type(field('Temporary password'), TEMP)
    await user.type(field('New password'), NEW)
    await user.type(field('Confirm new password'), NEW)
    await user.click(screen.getByRole('button', { name: 'Save password and continue' }))
    await waitFor(() => expect(router.state.location.pathname).toBe('/'))
    expect(await screen.findByRole('heading', { level: 1, name: 'Good afternoon, Sneha' })).toBeInTheDocument()
    expect(await screen.findByText('Password saved')).toBeInTheDocument()
    const sneha = identityDb.admins.find((a) => a.id === ADMIN_ID.sneha)!
    expect(sneha).toMatchObject({ must_change_password: false, password: NEW })
  })

  it('stays signed out when the admin signs out before the server has answered', async () => {
    const { user, router, context } = await open()
    let answer = () => {}
    const gate = new Promise<void>((resolve) => { answer = resolve })
    let givenUp = false
    server.use(http.post('*/v1/auth/change-password', async ({ request }) => {
      await gate
      // The mock keeps the browser's cookie itself: a browser takes none from a call it has given up.
      givenUp = request.signal.aborted
      return givenUp ? HttpResponse.error() : undefined
    }))
    await user.type(field('Temporary password'), TEMP)
    await user.type(field('New password'), NEW)
    await user.type(field('Confirm new password'), NEW)
    await user.click(screen.getByRole('button', { name: 'Save password and continue' }))
    await user.click(screen.getByRole('button', { name: 'Sign out' }))
    expect(await screen.findByRole('heading', { level: 1, name: 'Sign in to Shazlo One' })).toBeInTheDocument()
    answer()
    await waitFor(() => expect(givenUp).toBe(true))
    await waitFor(() => expect(localStorage).toHaveLength(0))
    expect(context.session.get()).toMatchObject({ status: 'signed_out', reason: 'signed_out' })
    await act(() => context.session.retry())
    expect(context.session.get().status).toBe('signed_out')
    expect(router.state.location.pathname).toBe('/sign-in')
    expect(screen.queryByText('Password saved')).toBeNull()
  })

  it('checks the fields before sending', async () => {
    const { user, identityDb } = await open()
    await user.click(screen.getByRole('button', { name: 'Save password and continue' }))
    expect(await screen.findByText('Enter the temporary password you signed in with.')).toBeInTheDocument()
    expect(field('Temporary password')).toHaveFocus()
    await user.type(field('Temporary password'), TEMP)
    await user.type(field('New password'), 'short-pw')
    await user.type(field('Confirm new password'), 'short-pw')
    await user.click(screen.getByRole('button', { name: 'Save password and continue' }))
    expect(await screen.findByText('Use at least 12 characters.')).toBeInTheDocument()
    expect(field('New password')).toHaveAttribute('aria-invalid', 'true')
    expect(field('New password')).toHaveFocus()
    await user.clear(field('New password'))
    await user.type(field('New password'), NEW)
    await user.click(screen.getByRole('button', { name: 'Save password and continue' }))
    expect(await screen.findByText('The two passwords do not match.')).toBeInTheDocument()
    expect(identityDb.admins.find((a) => a.id === ADMIN_ID.sneha)!.password).toBe(TEMP)
  })

  it('puts a wrong temporary password on its field', async () => {
    const { user, router } = await open()
    await user.type(field('Temporary password'), 'welcome-sneha-99')
    await user.type(field('New password'), NEW)
    await user.type(field('Confirm new password'), NEW)
    await user.click(screen.getByRole('button', { name: 'Save password and continue' }))
    await waitFor(() => expect(field('Temporary password')).toHaveAccessibleDescription('This is not your current password.'))
    expect(field('Temporary password')).toHaveFocus()
    expect(router.state.location.pathname).toBe('/change-password')
  })

  it('puts the API answer about the new password on its field', async () => {
    server.use(http.post('*/v1/auth/change-password', () => HttpResponse.json({ error: { code: 'validation_error', message: 'Request validation failed', request_id: 'r', details: [{ loc: ['body', 'new_password'], msg: 'This password is on a list of common passwords.', type: 'value_error' }] } }, { status: 422 })))
    const { user } = await open()
    await user.type(field('Temporary password'), TEMP)
    await user.type(field('New password'), NEW)
    await user.type(field('Confirm new password'), NEW)
    await user.click(screen.getByRole('button', { name: 'Save password and continue' }))
    await waitFor(() => expect(field('New password')).toHaveAccessibleDescription(expect.stringContaining('This password is on a list of common passwords.')))
    expect(field('New password')).toHaveFocus()
  })
})

// The same page for an admin who already has a password of their own and wants another.
describe('Change password, by choice', () => {
  const OWN = DEMO_ADMIN.password
  async function openOwn() {
    const view = await renderShell({ route: '/change-password' })
    await screen.findByRole('heading', { level: 1, name: 'Change your password' })
    return view
  }

  it('says nothing about a temporary password', async () => {
    await openOwn()
    expect(document.body).not.toHaveTextContent(/temporary/i)
    expect(document.body).not.toHaveTextContent(/welcome/i)
    expect(field('Current password')).toBeInTheDocument()
    expect(rule('Different from the current password')).toHaveTextContent('not yet')
  })

  it('names the current password in its messages', async () => {
    const { user } = await openOwn()
    await user.click(screen.getByRole('button', { name: 'Save password' }))
    expect(await screen.findByText('Enter your current password.')).toBeInTheDocument()
    await user.type(field('Current password'), OWN)
    await user.type(field('New password'), OWN)
    expect(await screen.findByText('Use a different password from your current one.')).toBeInTheDocument()
    expect(document.body).not.toHaveTextContent(/temporary/i)
  })

  it('goes back to Home without changing anything', async () => {
    const { user, router, identityDb } = await openOwn()
    await user.type(field('Current password'), OWN)
    await user.type(field('New password'), NEW)
    await user.click(screen.getByRole('link', { name: 'Back to Home' }))
    await waitFor(() => expect(router.state.location.pathname).toBe('/'))
    expect(identityDb.admins.find((a) => a.id === ADMIN_ID.naman)!.password).toBe(OWN)
  })

  it('saves the new password and lands on Home', async () => {
    const { user, router, identityDb } = await openOwn()
    await user.type(field('Current password'), OWN)
    await user.type(field('New password'), NEW)
    await user.type(field('Confirm new password'), NEW)
    await user.click(screen.getByRole('button', { name: 'Save password' }))
    await waitFor(() => expect(router.state.location.pathname).toBe('/'))
    expect(await screen.findByText('Password saved')).toBeInTheDocument()
    expect(identityDb.admins.find((a) => a.id === ADMIN_ID.naman)!.password).toBe(NEW)
  })
})

describe('Change password, with a temporary password', () => {
  it('still works when the access token ran out while the page was open', async () => {
    const { user, router, identityDb } = await open()
    identityDb.access.clear()
    await user.type(field('Temporary password'), TEMP)
    await user.type(field('New password'), NEW)
    await user.type(field('Confirm new password'), NEW)
    await user.click(screen.getByRole('button', { name: 'Save password and continue' }))
    await waitFor(() => expect(router.state.location.pathname).toBe('/'))
    expect(identityDb.admins.find((a) => a.id === ADMIN_ID.sneha)!.password).toBe(NEW)
  })

  it('offers no way back until the password is changed', async () => {
    const { router } = await open()
    expect(screen.queryByRole('link', { name: 'Back to Home' })).toBeNull()
    await act(() => router.navigate('/'))
    await waitFor(() => expect(router.state.location.pathname).toBe('/change-password'))
  })

  it('keeps its own words while saving, though the session no longer asks for a change', async () => {
    const { user, context } = await open()
    const titles = new Set<string>()
    const watch = new MutationObserver(() => {
      const h1 = document.querySelector('h1')?.textContent
      if (h1) titles.add(h1)
    })
    watch.observe(document.body, { childList: true, subtree: true, characterData: true })
    await user.type(field('Temporary password'), TEMP)
    await user.type(field('New password'), NEW)
    await user.type(field('Confirm new password'), NEW)
    await user.click(screen.getByRole('button', { name: 'Save password and continue' }))
    await screen.findByRole('heading', { level: 1, name: 'Good afternoon, Sneha' })
    watch.disconnect()
    expect(context.session.get().admin?.must_change_password).toBe(false)
    expect([...titles]).not.toContain('Change your password')
  })
})
