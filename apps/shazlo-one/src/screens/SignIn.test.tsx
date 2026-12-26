import { act, renderHook, screen, waitFor, within } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { describe, expect, it } from 'vitest'
import { AppContextProvider, createAppContext } from '../api/context'
import { DEMO_ADMIN, INVITED_ADMIN } from '../mocks/identity'
import { useSession } from '../session/useSession'
import { IDENTITY_URL, renderShell } from '../test/render'
import { server } from '../test/server'

const PITCH = 'One place to run Shazlo'
const POINTS = [
  ['Every module in one place', 'Each module opens here under one sign-in, with the pages your role allows.'],
  ['Every decision on record', 'Each decision is recorded under your name, and sellers see your reason word for word.'],
  ['Roles, not shared logins', 'Everyone has their own account and sees only the modules their role allows.'],
] as const

const font = (el: HTMLElement) => {
  const style = getComputedStyle(el)
  return { family: style.fontFamily, weight: style.fontWeight }
}

async function openSignIn(route = '/sign-in') {
  const view = await renderShell({ route, as: null })
  await screen.findByRole('heading', { level: 1, name: 'Sign in to Shazlo One' })
  return view
}

describe('A-01 sign in: the navy panel', () => {
  it('heads the panel with the pitch, set in semibold, with no full stop', async () => {
    await openSignIn()
    const panel = screen.getByRole('complementary', { name: PITCH })
    const heading = within(panel).getByRole('heading', { level: 2, name: PITCH })
    expect(font(heading).family).toContain('Bodoni Moda')
    expect(font(heading).weight).toBe('600')
  })

  it('makes three points, each an icon, a semibold title and a regular description', async () => {
    await openSignIn()
    const panel = screen.getByRole('complementary', { name: PITCH })
    const items = within(panel).getAllByRole('listitem')
    expect(items).toHaveLength(POINTS.length)
    POINTS.forEach(([title, body], i) => {
      const item = items[i]!
      const titleText = within(item).getByText(title)
      expect(font(titleText)).toEqual({ family: expect.stringContaining('Bodoni Moda'), weight: '600' })
      expect(font(within(item).getByText(body))).toEqual({ family: expect.stringContaining('Ovo'), weight: '400' })
      const icon = item.querySelector('svg')
      expect(icon).toHaveAttribute('aria-hidden', 'true')
      expect(icon).toHaveAttribute('stroke-width', '1.75')
    })
  })

  it('draws the new logo in amber, with no colour filter', async () => {
    await openSignIn()
    const panel = screen.getByRole('complementary', { name: PITCH })
    const logo = within(panel).getByRole('img', { name: 'Shazlo' })
    expect(logo).toHaveAttribute('data-tone', 'amber')
    expect(getComputedStyle(logo).filter).toMatch(/^(none)?$/)
    expect(getComputedStyle(logo.parentElement!).filter).toMatch(/^(none)?$/)
  })

  it('no longer says the tool is internal or logged', async () => {
    await openSignIn()
    expect(screen.queryByText(/internal tool/i)).toBeNull()
    expect(screen.queryByText(/access is logged/i)).toBeNull()
  })
})

describe('A-01 sign in: the form', () => {
  it('sets the heading in semibold and keeps the navy logo for phones', async () => {
    await openSignIn()
    const heading = screen.getByRole('heading', { level: 1, name: 'Sign in to Shazlo One' })
    expect(font(heading)).toEqual({ family: expect.stringContaining('Bodoni Moda'), weight: '600' })
    const phoneLogo = within(screen.getByRole('main')).getByRole('img', { name: 'Shazlo', hidden: true })
    expect(phoneLogo).toHaveAttribute('data-tone', 'navy')
  })

  it('says who resets a forgotten password, the question in semibold', async () => {
    await openSignIn()
    const question = screen.getByText('Forgot your password?')
    expect(font(question)).toEqual({ family: expect.stringContaining('Bodoni Moda'), weight: '600' })
    expect(question.parentElement).toHaveTextContent('Forgot your password? A super admin can reset it.')
    expect(screen.queryByText(/Admins & roles/)).toBeNull()
  })
})

describe('A-01 sign in: against identity-api', () => {
  async function submit(email: string, password: string, route?: string) {
    const view = await openSignIn(route)
    await view.user.type(screen.getByLabelText('Work email'), email)
    await view.user.type(screen.getByLabelText('Password', { selector: 'input' }), password)
    await view.user.click(screen.getByRole('button', { name: 'Sign in' }))
    return view
  }

  it('signs in and lands on Home', async () => {
    const { router } = await submit(DEMO_ADMIN.email, DEMO_ADMIN.password)
    await waitFor(() => expect(router.state.location.pathname).toBe('/'))
  })

  it('goes on to the page the sign-in link names, inside the shell', async () => {
    const { router } = await submit(DEMO_ADMIN.email, DEMO_ADMIN.password, `/sign-in?next=${encodeURIComponent('/admins?status=all')}`)
    await waitFor(() => expect(router.state.location.pathname).toBe('/admins'))
    expect(router.state.location.search).toBe('?status=all')
  })

  it('goes on to that page too when the admin signs in in another tab', async () => {
    const { context, router } = await renderShell({ route: `/sign-in?next=${encodeURIComponent('/admins?status=all')}`, as: null })
    await screen.findByRole('heading', { level: 1, name: 'Sign in to Shazlo One' })
    const answer = await context.identity.call((c) => c.POST('/v1/auth/login', { body: DEMO_ADMIN }))
    act(() => context.session.signIn(answer))
    await waitFor(() => expect(router.state.location.pathname).toBe('/admins'))
    expect(router.state.location.search).toBe('?status=all')
  })

  it.each(['/%5Cevil.example', '%2F%5Cevil.example', '%2F%2Fevil.example', 'https%3A%2F%2Fevil.example', '%2Fsign-in'])('lands on Home when the link names %s', async (next) => {
    const { router } = await submit(DEMO_ADMIN.email, DEMO_ADMIN.password, `/sign-in?next=${next}`)
    await waitFor(() => expect(router.state.location.pathname).toBe('/'))
  })

  it('sends an admin with a temporary password to change it first', async () => {
    const { router } = await submit(INVITED_ADMIN.email, INVITED_ADMIN.password)
    await waitFor(() => expect(router.state.location.pathname).toBe('/change-password'))
  })

  it('shows identity-api’s message for a wrong password', async () => {
    await submit(DEMO_ADMIN.email, 'not-the-password')
    expect(await screen.findByText('That email and password do not match. Check both and try again.')).toBeInTheDocument()
  })

  it('shows the rate-limit answer on 429', async () => {
    server.use(http.post('*/v1/auth/login', () => HttpResponse.json({ error: { code: 'rate_limited', message: 'Too many requests. Try again later.', request_id: 'r' } }, { status: 429, headers: { 'Retry-After': '60' } })))
    const { router } = await submit(DEMO_ADMIN.email, DEMO_ADMIN.password)
    expect(await screen.findByText('Too many requests. Try again later.')).toBeInTheDocument()
    expect(router.state.location.pathname).toBe('/sign-in')
  })

  it('refuses a wrong password at once in a tab that another tab has signed in meanwhile', async () => {
    const context = createAppContext({ identityUrl: IDENTITY_URL, channel: null })
    const { result } = renderHook(() => useSession(), { wrapper: ({ children }) => <AppContextProvider value={context}>{children}</AppContextProvider> })
    await act(() => result.current.signIn(DEMO_ADMIN.email, DEMO_ADMIN.password))
    // The tab holds a token: a renewal of this 401 would wait for the sign-in that is asking for it.
    await expect(result.current.signIn(DEMO_ADMIN.email, 'wrong-password')).rejects.toMatchObject({ status: 401 })
    expect(context.session.get().status).toBe('signed_in')
    context.session.close()
  })

  it('says when the sign-out could not be confirmed, and opens no session on the next load', async () => {
    let refreshes = 0
    const { context, user } = await renderShell({ route: '/' })
    server.use(
      http.post('*/v1/auth/logout', () => HttpResponse.error()),
      http.post('*/v1/auth/refresh', () => {
        refreshes += 1
        return HttpResponse.error()
      }),
    )
    await user.click(await screen.findByRole('button', { name: 'Sign out' }))
    await screen.findByRole('heading', { level: 1, name: 'Sign in to Shazlo One' })
    expect(await screen.findByText(/We could not confirm your sign-out/)).toBeInTheDocument()
    await act(() => context.session.retry())
    expect(await screen.findByText(/We could not confirm your sign-out/)).toBeInTheDocument()
    expect(refreshes).toBe(0)
  })
})
