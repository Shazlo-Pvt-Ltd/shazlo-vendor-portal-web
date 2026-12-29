import type * as M from '../model'
import type { components } from '../schema'

// The seller's size chart beside a product under review (#439): vendor-api's
// `GET /v1/admin/vendors/{vendor_id}/size-charts/{group}`. Which chart a product type uses is the seller
// portal's rule (apps/vendor-portal/src/lib/catalog.ts); sizeCharts.test.ts keeps the two the same.
type Out = components['schemas']['SizeChartOut']
export type SizeChartGroup = 'bottoms' | 'tops' | 'dresses' | 'jackets'

const GROUP_OF: Record<string, SizeChartGroup | null> = {
  Kurtas: 'dresses', Kurtis: 'dresses', Sarees: null, Lehengas: 'dresses', Dupattas: null, Stoles: null,
  Shirts: 'tops', 'T-shirts': 'tops', Tops: 'tops', Dresses: 'dresses', 'Co-ords': 'dresses',
  Skirts: 'bottoms', Jeans: 'bottoms', Trousers: 'bottoms', Palazzos: 'bottoms',
  Jackets: 'jackets', Blazers: 'jackets',
}

const ALIASES: Record<string, string> = {
  kurta: 'Kurtas', 'kurta set': 'Kurtas', anarkali: 'Kurtas', kurti: 'Kurtis', tunic: 'Kurtis',
  saree: 'Sarees', sari: 'Sarees', lehenga: 'Lehengas', 'lehenga choli': 'Lehengas', ghagra: 'Lehengas',
  dupatta: 'Dupattas', stole: 'Stoles', scarf: 'Stoles', shawl: 'Stoles',
  shirt: 'Shirts', overshirt: 'Shirts', tshirt: 'T-shirts', 't shirt': 'T-shirts', tee: 'T-shirts', top: 'Tops', blouse: 'Tops',
  dress: 'Dresses', 'co ord': 'Co-ords', coord: 'Co-ords', 'co ord set': 'Co-ords',
  skirt: 'Skirts', jean: 'Jeans', denim: 'Jeans', trouser: 'Trousers', pant: 'Trousers', pants: 'Trousers', palazzo: 'Palazzos',
  jacket: 'Jackets', 'nehru jacket': 'Jackets', blazer: 'Blazers',
}

const simplify = (text: string) => text.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, ' ').trim()
const singular = (word: string) => word.replace(/s$/, '')

/** The chart group of a product's `category`; null for a type without a chart, or one not known. */
export function sizeChartGroupOf(category: unknown): SizeChartGroup | null {
  if (typeof category !== 'string') return null
  const value = simplify(category)
  if (!value) return null
  const types = Object.keys(GROUP_OF)
  const type =
    types.find((t) => simplify(t) === value) ??
    ALIASES[value] ??
    ALIASES[singular(value)] ??
    types.find((t) => singular(simplify(t)) === singular(value))
  return type ? (GROUP_OF[type] ?? null) : null
}

// Each group's measurements and the order of sizes (services/size_charts.py).
const MEASUREMENTS: Record<SizeChartGroup, readonly string[]> = {
  bottoms: ['waist', 'hip', 'inseam', 'length'],
  tops: ['chest', 'shoulder', 'sleeve', 'length'],
  dresses: ['bust', 'waist', 'hip', 'length'],
  jackets: ['chest', 'shoulder', 'sleeve', 'length'],
}
const SIZE_ORDER = ['XS', 'S', 'M', 'L', 'XL', 'XXL', '3XL', 'One size', ...Array.from({ length: 15 }, (_, i) => String(26 + i))]

const capital = (word: string) => word.charAt(0).toUpperCase() + word.slice(1)

/** The chart as the review's card shows it; null when the brand has saved none. */
export function toSizeChart(out: Out, productType: string): M.SizeChart | null {
  const columns = MEASUREMENTS[out.group as SizeChartGroup] ?? []
  const measurements = out.measurements as Record<string, Record<string, unknown>>
  // Sorted here: JSON's number-like keys (waist sizes) come out of an object first.
  const sizes = Object.keys(measurements).sort((a, b) => SIZE_ORDER.indexOf(a) - SIZE_ORDER.indexOf(b))
  const photo = out.photo_url
  if (sizes.length === 0) return photo ? { kind: 'photo', product_type: productType, url: photo } : null
  return {
    kind: 'table',
    product_type: productType,
    measurements: columns.map(capital),
    rows: sizes.map((size) => ({
      size,
      cm: columns.map((column) => {
        const value = measurements[size]?.[column]
        return typeof value === 'number' && Number.isFinite(value) ? value : null
      }),
    })),
    ...(photo ? { photo_url: photo } : {}),
  }
}
