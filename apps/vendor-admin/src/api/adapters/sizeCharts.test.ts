import { describe, expect, it } from 'vitest'
// The seller portal's own rules, so the two apps cannot drift apart.
import { matchProductType, PRODUCT_TYPES, SIZE_CHART_GROUP } from '../../../../vendor-portal/src/lib/catalog'
import type { components } from '../schema'
import { sizeChartGroupOf, toSizeChart } from './sizeCharts'

type Out = components['schemas']['SizeChartOut']
const out = (over: Partial<Out> = {}): Out => ({ group: 'bottoms', measurements: {}, photo_asset_id: null, photo_url: null, updated_at: '2026-11-01T00:00:00Z', ...over })

describe('sizeChartGroupOf', () => {
  it('gives every product type the group the seller portal gives it, however the category is written', () => {
    for (const type of PRODUCT_TYPES) {
      for (const text of [type, type.toLowerCase(), ` ${type.toUpperCase()} `]) expect([text, sizeChartGroupOf(text)]).toEqual([text, SIZE_CHART_GROUP[type]])
    }
  })

  it('reads other spellings as the seller portal does', () => {
    for (const text of ['kurta', 'T shirt', 'co-ord sets', 'pants', 'nehru jacket', 'shawls', 'bags', 'Clothing', '']) {
      const type = matchProductType(text)
      expect([text, sizeChartGroupOf(text)]).toEqual([text, type ? SIZE_CHART_GROUP[type] : null])
    }
    expect(sizeChartGroupOf(undefined)).toBeNull()
    expect(sizeChartGroupOf(42)).toBeNull()
  })
})

describe('toSizeChart', () => {
  it('lists the group’s measurements as columns and the sizes in size order', () => {
    // Waist sizes are number-like keys, which JavaScript puts first: the chart must not.
    const measurements = { S: { waist: 70, hip: 96, inseam: null, length: 100 }, '32': { waist: 81 }, '28': { waist: 71 } }
    expect(toSizeChart(out({ measurements }), 'jeans')).toEqual({
      kind: 'table',
      product_type: 'jeans',
      measurements: ['Waist', 'Hip', 'Inseam', 'Length'],
      rows: [
        { size: 'S', cm: [70, 96, null, 100] },
        { size: '28', cm: [71, null, null, null] },
        { size: '32', cm: [81, null, null, null] },
      ],
    })
  })

  it('keeps the photo, with the table or on its own', () => {
    expect(toSizeChart(out({ group: 'tops', photo_url: 'https://img.test/c.jpg' }), 'shirts')).toEqual({ kind: 'photo', product_type: 'shirts', url: 'https://img.test/c.jpg' })
    expect(toSizeChart(out({ group: 'tops', measurements: { M: { chest: 96 } }, photo_url: 'https://img.test/c.jpg' }), 'shirts')).toMatchObject({ kind: 'table', photo_url: 'https://img.test/c.jpg' })
  })

  it('is null when nothing is saved', () => {
    expect(toSizeChart(out({ updated_at: null }), 'jeans')).toBeNull()
  })
})
