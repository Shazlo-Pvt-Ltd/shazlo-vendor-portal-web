import { screen, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { renderApp } from '../test/render'
import { mockDb, setupMockApi } from '../test/server'

setupMockApi()

describe('a long page title in the breadcrumb', () => {
  it('is cut with an ellipsis, and keeps the whole text', async () => {
    const title = 'Hand block printed indigo cotton kurta with mirror work and tassels '.repeat(3).trim()
    const product = mockDb.products.find((p) => p.sku === 'KS-DAB-042')!
    product.working!.content.title = title
    await renderApp({ route: `/products/${product.id}` })
    const trail = await screen.findByRole('navigation', { name: 'Breadcrumb' })
    const last = await within(trail).findByText(title)
    expect(last).toHaveAttribute('aria-current', 'page')
    expect(last).toHaveAttribute('title', title)
    // An ellipsis needs a box with a width: a block inside an item that may shrink below its text.
    expect(last).toHaveStyle({ fontWeight: '400', display: 'block', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' })
    const item = getComputedStyle(last.closest('li')!)
    expect([item.minWidth, item.flexShrink]).toEqual(['0px', '1'])
    // The places before it are never squeezed.
    expect(getComputedStyle(within(trail).getByText('Products').closest('li')!).flexShrink).toBe('0')
  })
})
