import { act, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { renderShell } from '../test/render'

afterEach(() => vi.restoreAllMocks())

it('a page opened from a link starts at its top; Back leaves the position to the browser', async () => {
  const scrollTo = vi.spyOn(window, 'scrollTo').mockImplementation(() => {})
  const { user, router } = await renderShell()
  await screen.findByRole('heading', { level: 1, name: /^Good / })
  expect(scrollTo).not.toHaveBeenCalled()

  await user.click(screen.getByRole('link', { name: 'Admins & roles' }))
  await screen.findByRole('heading', { level: 1, name: 'Admins & roles' })
  expect(scrollTo).toHaveBeenCalledTimes(1)
  expect(scrollTo).toHaveBeenCalledWith(0, 0)

  await act(() => router.navigate('/admins?status=active'))
  expect(scrollTo).toHaveBeenCalledTimes(1)

  await act(() => router.navigate(-2))
  await waitFor(() => expect(router.state.location.pathname).toBe('/'))
  await screen.findByRole('heading', { level: 1, name: /^Good / })
  expect(scrollTo).toHaveBeenCalledTimes(1)
})
