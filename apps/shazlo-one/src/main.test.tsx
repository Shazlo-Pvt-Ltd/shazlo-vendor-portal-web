import { act, screen } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { expect, it } from 'vitest'
import { server } from './test/server'

it('says it is checking the session until identity-api answers, instead of a blank page', async () => {
  let answer = () => {}
  const answered = new Promise<void>((resolve) => (answer = resolve))
  server.use(
    http.post('*/v1/auth/refresh', async () => {
      await answered
      return HttpResponse.json({ error: { code: 'unauthorized', message: 'Sign in' } }, { status: 401 })
    }),
  )
  window.history.replaceState(null, '', '/admins')
  document.body.innerHTML = '<div id="root"></div>'
  await act(async () => {
    await import('./main')
  })
  expect(await screen.findByRole('status', { name: 'Checking your session' })).toBeInTheDocument()
  expect(window.location.pathname).toBe('/admins')

  answer()
  expect(await screen.findByLabelText(/email/i, {}, { timeout: 20_000 })).toBeInTheDocument()
  expect(window.location.pathname + window.location.search).toBe('/sign-in?next=%2Fadmins')
})
