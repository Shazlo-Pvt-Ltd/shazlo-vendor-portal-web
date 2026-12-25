import { screen, waitFor } from '@testing-library/react'
import { expect, it } from 'vitest'
import { renderModule } from '../../test/render'

it('the crumb under Vendors says All vendors, as the page’s own tab does', async () => {
  const { shell } = renderModule({ route: '/vendors' })
  await screen.findByRole('heading', { level: 1, name: 'Vendors' }, { timeout: 20_000 })
  await waitFor(() => expect(shell.titles().at(-1)).toEqual({ path: '/vendors', title: 'All vendors' }))
})
