import { cleanup, screen, waitFor, within } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { beforeAll, describe, expect, it } from 'vitest'
import { DEMO_STAFF } from '../../mocks/db'
import { countdownClock } from '../../test/countdown'
import { renderApp } from '../../test/render'
import { setupMockApi } from '../../test/server'
import { typeFast } from '../../test/typeFast'

const { server, db } = setupMockApi()
const SLOW = { timeout: 8000 }
const FORM = 'Confirm your email'
const SUBMIT = 'Confirm my email'
const REFUSED = 'That password is not right, or this link has expired or was already used.'
const CONFIRMED = 'Your email is confirmed'
const EXPIRED = 'This link has expired or was already used'

beforeAll(async () => {
  await import('./VerifyEmail')
})

/** Meera has just signed up: her email waits to be confirmed, with this link. */
function unconfirmed(token = 'verify-meera') {
  const meera = db().users.find((u) => u.email === DEMO_STAFF.email)!
  meera.verified = false
  db().tokens.set(token, { kind: 'verify', userId: meera.id })
  return meera
}

/** Counts the calls to an endpoint without answering them (the mock API still does). */
function count(path: string) {
  const calls: unknown[] = []
  server.use(
    http.post(`*${path}`, async ({ request }) => {
      calls.push(await request.clone().json())
    }),
  )
  return calls
}

async function open(route: string, heading: string) {
  const view = await renderApp({ route, signedIn: false })
  expect(await screen.findByRole('heading', { level: 1, name: heading }, SLOW)).toBeInTheDocument()
  return view
}

/** Types the password and presses the button. */
async function confirm(user: Awaited<ReturnType<typeof open>>['user'], password: string = DEMO_STAFF.password) {
  await typeFast(user, screen.getByLabelText('Password'), password)
  await user.click(screen.getByRole('button', { name: SUBMIT }))
}

describe('Verify your email', () => {
  it('sends nothing until the seller types the sign-up password, then offers to sign in', async () => {
    const meera = unconfirmed()
    const calls = count('/v1/auth/verify-email')
    const { user } = await open('/verify-email#token=verify-meera', FORM)
    // Opening the link, as a mail scanner or a stranger to the sign-up would, confirms nothing.
    expect(calls).toEqual([])
    expect(meera.verified).toBe(false)
    expect(screen.getByLabelText('Password')).toHaveAttribute('autocomplete', 'current-password')

    await confirm(user)
    expect(await screen.findByRole('heading', { level: 1, name: CONFIRMED })).toHaveFocus()
    expect(calls).toEqual([{ token: 'verify-meera', password: DEMO_STAFF.password }])
    expect(meera.verified).toBe(true)
    const signIn = screen.getByRole('link', { name: 'Sign in' })
    expect(signIn).toHaveAttribute('href', '/login')
    expect(signIn).toHaveClass('MuiButton-contained')
  })

  it('tells someone who did not sign up to close the page, and someone who forgot the password to reset it', async () => {
    unconfirmed()
    await open('/verify-email#token=verify-meera', FORM)
    expect(screen.getByText(/^Did not apply to sell on Shazlo\? Close this page\./)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Reset it' })).toHaveAttribute('href', '/forgot-password')
  })

  it('takes the token out of the address bar and the history at once', async () => {
    unconfirmed()
    const { router } = await open('/verify-email#token=verify-meera', FORM)
    await waitFor(() => expect(router.state.location).toMatchObject({ pathname: '/verify-email', search: '', hash: '' }))
    expect(router.state.historyAction).toBe('REPLACE')
  })

  it('also takes the token from a ?token= query, and removes that too', async () => {
    unconfirmed('from-query')
    const { user, router } = await open('/verify-email?token=from-query', FORM)
    await waitFor(() => expect(router.state.location.search).toBe(''))
    await confirm(user)
    expect(await screen.findByRole('heading', { level: 1, name: CONFIRMED })).toBeInTheDocument()
  })

  it('asks for a password before sending anything', async () => {
    unconfirmed()
    const calls = count('/v1/auth/verify-email')
    const { user } = await open('/verify-email#token=verify-meera', FORM)
    await user.click(screen.getByRole('button', { name: SUBMIT }))
    expect(screen.getByLabelText('Password')).toHaveAccessibleDescription('Enter the password you chose when you applied.')
    expect(screen.getByLabelText('Password')).toHaveFocus()
    expect(calls).toEqual([])
  })

  it('sends once for a double click', async () => {
    unconfirmed()
    const calls = count('/v1/auth/verify-email')
    const { user } = await open('/verify-email#token=verify-meera', FORM)
    await typeFast(user, screen.getByLabelText('Password'), DEMO_STAFF.password)
    await user.dblClick(screen.getByRole('button', { name: SUBMIT }))
    await screen.findByRole('heading', { level: 1, name: CONFIRMED })
    expect(calls).toHaveLength(1)
  })

  it('lets a wrong password be corrected with the same link', async () => {
    const meera = unconfirmed()
    const { user } = await open('/verify-email#token=verify-meera', FORM)
    await confirm(user, 'not the password at all')
    await waitFor(() => expect(screen.getByLabelText('Password')).toHaveAccessibleDescription(REFUSED))
    expect(screen.getByLabelText('Password')).toHaveValue('')
    expect(meera.verified).toBe(false)
    await confirm(user)
    expect(await screen.findByRole('heading', { level: 1, name: CONFIRMED })).toBeInTheDocument()
  })

  it('says a used link may be used, and offers to sign in or a new one', async () => {
    unconfirmed()
    const first = await open('/verify-email#token=verify-meera', FORM)
    await confirm(first.user)
    await screen.findByRole('heading', { level: 1, name: CONFIRMED })
    cleanup()
    // The same link again.
    const { user } = await open('/verify-email#token=verify-meera', FORM)
    expect(screen.queryByRole('form', { name: 'Get a new link' })).toBeNull()
    expect(screen.queryByRole('link', { name: 'sign in' })).toBeNull()
    await confirm(user)
    expect(await screen.findByRole('form', { name: 'Get a new link' })).toBeInTheDocument()
    expect(screen.getByLabelText('Password')).toHaveAccessibleDescription(REFUSED)
    expect(screen.getByText(/^If you already confirmed your email,/)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'sign in' })).toHaveAttribute('href', '/login')
  })

  it.each([
    ['no token at all', '/verify-email'],
    ['an empty token', '/verify-email#token='],
    ['a token longer than any vendor-api makes', `/verify-email#token=${'a'.repeat(5000)}`],
  ])('shows the expired page without calling the API for %s', async (_name, route) => {
    const calls = count('/v1/auth/verify-email')
    await open(route, EXPIRED)
    expect(screen.getByRole('link', { name: 'sign in' })).toHaveAttribute('href', '/login')
    expect(calls).toEqual([])
  })

  it('keeps the password and says why when the server cannot be reached', async () => {
    unconfirmed()
    db().faults.push({ path: '/v1/auth/verify-email', network: true })
    const { user } = await open('/verify-email#token=verify-meera', FORM)
    await confirm(user)
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not reach the server.')
    await user.click(screen.getByRole('button', { name: SUBMIT }))
    expect(await screen.findByRole('heading', { level: 1, name: CONFIRMED })).toBeInTheDocument()
  })

  it('counts down after too many attempts', async () => {
    unconfirmed()
    server.use(http.post('*/v1/auth/verify-email', () => HttpResponse.json({ error: { code: 'rate_limited', message: 'x' } }, { status: 429, headers: { 'Retry-After': '30' } }), { once: true }))
    const { user } = await open('/verify-email#token=verify-meera', FORM)
    const countdown = countdownClock(30)
    await confirm(user)
    countdown((await screen.findByText(/Too many attempts. Try again in \d+ s\./)).textContent, /Try again in (\d+) s\./)
    expect(screen.getByRole('button', { name: SUBMIT })).toBeDisabled()
  })

  it('asks a signed-in seller first, and spends nothing until they choose', async () => {
    unconfirmed()
    const calls = count('/v1/auth/verify-email')
    await renderApp({ route: '/verify-email#token=verify-meera', signedIn: true })
    expect(await screen.findByRole('heading', { name: 'You are signed in' }, SLOW)).toBeInTheDocument()
    expect(calls).toEqual([])
  })
})

describe('asking for a new link', () => {
  async function openExpired() {
    const view = await open('/verify-email', EXPIRED)
    return { ...view, form: screen.getByRole('form', { name: 'Get a new link' }) }
  }

  it('sends one, says the same whatever the address, and waits before the next', async () => {
    const meera = unconfirmed()
    const { user, form } = await openExpired()
    expect(within(form).getByRole('textbox', { name: 'Your email' })).toHaveAttribute('autocomplete', 'email')
    await typeFast(user, within(form).getByRole('textbox', { name: 'Your email' }), ` ${meera.email} `)
    await user.dblClick(within(form).getByRole('button', { name: 'Send the email again' }))
    const sent = await screen.findByText('If that email needs a new link, it is on its way. Check your inbox and spam folder.')
    expect(sent.textContent).not.toMatch(/already|registered|no account|not found|exists/i)
    expect(within(form).getByRole('button', { name: /^Send again in \d+ s$/ })).toBeDisabled()
    expect(db().emails).toEqual([expect.objectContaining({ to: meera.email, kind: 'verify' })])
  })

  it('checks the address before sending anything', async () => {
    const calls = count('/v1/auth/resend-verification')
    const { user, form } = await openExpired()
    await typeFast(user, within(form).getByRole('textbox', { name: 'Your email' }), 'nope')
    await user.click(within(form).getByRole('button', { name: 'Send the email again' }))
    expect(within(form).getByRole('textbox', { name: 'Your email' })).toHaveAccessibleDescription('Enter an email like name@brand.in.')
    expect(within(form).getByRole('textbox', { name: 'Your email' })).toHaveFocus()
    expect(calls).toEqual([])
  })

  it('shows the wait from Retry-After', async () => {
    server.use(http.post('*/v1/auth/resend-verification', () => HttpResponse.json({ error: { code: 'rate_limited', message: 'x' } }, { status: 429, headers: { 'Retry-After': '90' } }), { once: true }))
    const { user, form } = await openExpired()
    await typeFast(user, within(form).getByRole('textbox', { name: 'Your email' }), 'meera@kalkistudio.in')
    const countdown = countdownClock(90)
    await user.click(within(form).getByRole('button', { name: 'Send the email again' }))
    expect(await screen.findByText('Too many attempts.')).toBeInTheDocument()
    const again = await within(form).findByRole('button', { name: /^Send again in \d+ s$/ })
    expect(again).toBeDisabled()
    countdown(again.textContent, /Send again in (\d+) s/)
  })
})
