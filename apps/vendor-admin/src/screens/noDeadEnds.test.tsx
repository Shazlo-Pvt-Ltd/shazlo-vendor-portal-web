import { VENDOR_IDS, PRODUCT_IDS, brandReviewId, productReviewId } from '@shazlo/mock-vendor-api'
import { screen, waitFor } from '@testing-library/react'
import { delay, http, HttpResponse } from 'msw'
import { describe, expect, it } from 'vitest'
import { renderModule, VENDOR_API_URL } from '../test/render'
import { server } from '../test/server'

// The shell sends the module nowhere until the module has named the page it is on (ModuleHost's
// onModuleTitle). So a page that is still loading, or did not load, must have a name too: without one
// the sidebar and the top bar do nothing.

const PAGES = [
  ['a vendor', `/vendors/${VENDOR_IDS.rann}`, '/v1/admin/vendors/:id', 'Vendor'],
  ['a product review', `/review/product/${productReviewId(PRODUCT_IDS.ajrakh)}`, '/v1/admin/reviews/:id', 'Product review'],
  ['a brand page review', `/review/brand/${brandReviewId(VENDOR_IDS.nila)}`, '/v1/admin/reviews/:id', 'Brand page review'],
] as const

describe('every page names itself to the shell', { timeout: 40_000 }, () => {
  it.each(PAGES)('%s, while it loads', async (_what, path, api, title) => {
    server.use(http.get(`${VENDOR_API_URL}${api}`, () => delay('infinite')))
    const { shell } = renderModule({ route: path })
    await waitFor(() => expect(shell.titles()).toContainEqual({ path, title }), { timeout: 10_000 })
  })

  it.each(PAGES)('%s, when it did not load', async (_what, path, api, title) => {
    server.use(http.get(`${VENDOR_API_URL}${api}`, () => HttpResponse.json({ error: { code: 'bad_request', message: 'Down', request_id: 'r' } }, { status: 400 })))
    const { shell } = renderModule({ route: path })
    expect(await screen.findByRole('button', { name: 'Try again' }, { timeout: 10_000 })).toBeInTheDocument()
    expect(shell.titles().at(-1)).toEqual({ path, title })
  })
})
