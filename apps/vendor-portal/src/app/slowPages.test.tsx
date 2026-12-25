import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it, vi } from 'vitest'
import { renderPortal } from '../session/renderPortal'

// A page's code is downloaded the first time it is opened. Here the brand page's is held back, as on a slow phone.
const download = vi.hoisted(() => {
  let finish = () => {}
  const done = new Promise<void>((resolve) => (finish = resolve))
  return { done, finish }
})
vi.mock('../screens/brand/BrandEditor', async (original) => {
  await download.done
  return original()
})

it('a page whose code is still on its way shows that it is loading, not the page before it', async () => {
  renderPortal({ route: '/help' })
  await screen.findByRole('heading', { level: 1, name: 'Help & support' })
  const link = within(screen.getByRole('navigation', { name: 'Seller sections' })).getByRole('link', { name: /^Brand page/ })
  await userEvent.click(link)

  expect(await screen.findByRole('status', { name: 'Loading' })).toBeInTheDocument()
  expect(screen.queryByRole('heading', { level: 1, name: 'Help & support' })).toBeNull()
  expect(link).toHaveAttribute('aria-current', 'page')

  download.finish()
  expect(await screen.findByRole('heading', { level: 1, name: 'Brand page' }, { timeout: 20_000 })).toBeInTheDocument()
  await waitFor(() => expect(screen.queryByRole('status', { name: 'Loading' })).toBeNull())
})
