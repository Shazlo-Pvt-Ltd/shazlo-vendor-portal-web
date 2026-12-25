import { screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { renderShell } from '../test/render'

// A page's code is downloaded the first time it is opened. Here one page's is held back, as on a slow line.
const download = vi.hoisted(() => {
  let finish = () => {}
  const done = new Promise<void>((resolve) => (finish = resolve))
  return { done, finish }
})
vi.mock('../screens/Admins', async (original) => {
  await download.done
  return original()
})

it('a page whose code is still on its way shows that it is loading, not the page before it', async () => {
  const { user } = await renderShell()
  const before = await screen.findByRole('heading', { level: 1, name: /^Good / })
  await user.click(screen.getByRole('link', { name: 'Admins & roles' }))

  expect(await screen.findByRole('status', { name: 'Loading' })).toBeInTheDocument()
  expect(before).not.toBeInTheDocument()

  download.finish()
  expect(await screen.findByRole('heading', { level: 1, name: 'Admins & roles' }, { timeout: 20_000 })).toHaveFocus()
})
