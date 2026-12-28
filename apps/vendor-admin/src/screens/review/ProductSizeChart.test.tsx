import { PRODUCT_IDS, productReviewId, VENDOR_IDS } from '@shazlo/mock-vendor-api'
import { screen, waitFor, within } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { describe, expect, it } from 'vitest'
import { renderModule, VENDOR_API_URL } from '../../test/render'
import { server } from '../../test/server'

// The seller's size chart on the product review (#439): the chart the brand has saved now, or
// nothing that claims otherwise.
const CHART_URL = `${VENDOR_API_URL}/v1/admin/vendors/:id/size-charts/:group`

async function open(productId: string, title: string) {
  const view = renderModule({ route: `/review/product/${productReviewId(productId)}` })
  // The first screen in a file compiles on demand; give it room.
  await screen.findByRole('heading', { level: 1, name: title }, { timeout: 10_000 })
  return view
}

const sizes = () => screen.getByRole('region', { name: 'Sizes and stock' })
const chartRegion = () => screen.findByRole('region', { name: 'Size chart' })
const headers = (chart: HTMLElement) => within(chart).getAllByRole('columnheader').map((c) => c.textContent)

// What the page asked for, as "vendor/group".
function chartReads() {
  const reads: string[] = []
  server.use(http.get(CHART_URL, ({ params }) => { reads.push(`${String(params.id)}/${String(params.group)}`) }))
  return reads
}

describe('A-05 Product review: the size chart', { timeout: 40_000 }, () => {
  it('shows the kurta chart the brand saved, with the columns of its group', async () => {
    const reads = chartReads()
    await open(PRODUCT_IDS.ajrakh, 'Ajrakh Block-Print Kurta')
    const chart = await chartRegion()
    expect(headers(chart)).toEqual(['Size', 'Bust (cm)', 'Waist (cm)', 'Hip (cm)', 'Length (cm)'])
    const row = within(chart).getByRole('rowheader', { name: 'M' }).closest('tr')!
    expect(within(row).getAllByRole('cell').map((c) => c.textContent)).toEqual(['92', '76', '100', '106.5'])
    expect(reads).toEqual([`${VENDOR_IDS.kalki}/dresses`])
    expect(sizes()).not.toHaveTextContent('No size chart')
  })

  it('shows a photo of the brand’s own chart', async () => {
    await open(PRODUCT_IDS.handloom, 'Handloom Cotton Shirt — Rust')
    const chart = await chartRegion()
    expect(within(chart).getByRole('img', { name: 'The brand’s size chart for shirts' })).toBeInTheDocument()
    expect(within(chart).queryByRole('table')).toBeNull()
  })

  it('shows both when the brand saved measurements and a photo', async () => {
    server.use(
      http.get(CHART_URL, () =>
        HttpResponse.json({ group: 'dresses', measurements: { M: { bust: 92, waist: null, hip: null, length: null } }, photo_asset_id: 'a', photo_url: 'https://img.test/chart.jpg', updated_at: '2026-11-01T00:00:00Z' }),
      ),
    )
    await open(PRODUCT_IDS.ajrakh, 'Ajrakh Block-Print Kurta')
    const chart = await chartRegion()
    expect(within(chart).getByRole('table')).toBeInTheDocument()
    expect(within(chart).getByRole('img', { name: 'The brand’s size chart for kurtas' })).toHaveAttribute('src', 'https://img.test/chart.jpg')
  })

  it('says there is none when the brand has not saved one for that group', async () => {
    const reads = chartReads()
    await open(PRODUCT_IDS.dabuSkirt, 'Dabu Print Wrap Skirt')
    await waitFor(() => expect(sizes()).toHaveTextContent('No size chart for skirts.'))
    expect(screen.queryByRole('region', { name: 'Size chart' })).toBeNull()
    expect(reads).toEqual([`${VENDOR_IDS.kalki}/bottoms`])
  })

  it('asks for no chart for a type that has none', async () => {
    const reads = chartReads()
    await open(PRODUCT_IDS.phulkari, 'Phulkari Dupatta — Mustard')
    expect(screen.queryByRole('region', { name: 'Size chart' })).toBeNull()
    expect(sizes()).not.toHaveTextContent('No size chart')
    expect(reads).toEqual([])
  })

  it('does not claim there is no chart when it cannot be read', async () => {
    let failed = 0
    server.use(
      http.get(CHART_URL, () => {
        failed += 1
        return HttpResponse.json({ error: { code: 'internal_error', message: 'Down', request_id: 'r' } }, { status: 500 })
      }),
    )
    await open(PRODUCT_IDS.ajrakh, 'Ajrakh Block-Print Kurta')
    await waitFor(() => expect(failed).toBeGreaterThan(0))
    expect(screen.queryByRole('region', { name: 'Size chart' })).toBeNull()
    expect(sizes()).not.toHaveTextContent('No size chart')
  })
})
