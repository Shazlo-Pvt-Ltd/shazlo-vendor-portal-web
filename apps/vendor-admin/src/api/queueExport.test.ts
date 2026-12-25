import { describe, expect, it } from 'vitest'
import { createApi } from './http'
import type { ApiPaths } from './client'
import { fetchEveryQueueItem } from './queries'

// The CSV export reads every item by walking the queue's cursor (#336): no offset, so no row is
// skipped or repeated, and no cap (an offset past 100,000 is a 422 on vendor-api).

const ROWS = 100_250

const row = (n: number) => ({ id: `id-${n}`, kind: 'product', subject_id: `p-${n}`, title: `Item ${n}`, detail: 'SKU', vendor: { id: 'v', name: 'V' }, submitted_at: '2026-11-01T10:00:00Z', change: 'new', resubmission: 0, thumbnail_url: null })

// A queue of `ROWS` items served as vendor-api pages it: `after` in, `next_after` out.
function fakeQueue(next: (end: number) => string | null = (end) => (end < ROWS ? `c${end}` : null)) {
  const queries: URLSearchParams[] = []
  const api = createApi<ApiPaths>({ baseUrl: 'http://fake.test', getToken: () => 't' })
  api.call = (async () => {
    throw new Error('replaced below')
  }) as typeof api.call
  const client = {
    GET: async (_: string, init: { params: { query: Record<string, unknown> } }) => {
      const query = new URLSearchParams(Object.entries(init.params.query).flatMap(([k, v]) => (v === undefined ? [] : [[k, String(v)]])))
      queries.push(query)
      if (query.has('offset')) throw new Error('the export must not use offsets')
      const start = query.has('after') ? Number(query.get('after')!.slice(1)) : 0
      const limit = Number(query.get('limit'))
      const items = Array.from({ length: Math.min(limit, ROWS - start) }, (_, i) => row(start + i))
      return { items, total: ROWS, limit, offset: 0, next_after: next(start + items.length), counts: { all: ROWS, product: ROWS, brand_page: 0, application: 0 }, vendors: [] }
    },
  }
  api.call = (async (send: (c: typeof client) => unknown) => send(client)) as unknown as typeof api.call
  return { api, queries }
}

describe('fetchEveryQueueItem', () => {
  it('exports more than 100,100 rows without skipping or repeating one, and quickly', async () => {
    const { api, queries } = fakeQueue()
    const started = performance.now()
    const items = await fetchEveryQueueItem(api, { kind: 'product' })
    expect(performance.now() - started).toBeLessThan(10_000)
    expect(items).toHaveLength(ROWS)
    expect(new Set(items.map((i) => i.id)).size).toBe(ROWS)
    expect([items[0]!.id, items.at(-1)!.id]).toEqual(['id-0', `id-${ROWS - 1}`])
    expect(queries).toHaveLength(Math.ceil(ROWS / 100))
    expect(queries.every((q) => q.get('kind') === 'product' && q.get('limit') === '100')).toBe(true)
  })

  it('stops with an error, not for ever, when the server’s cursor does not move', async () => {
    const { api, queries } = fakeQueue(() => 'c0')
    await expect(fetchEveryQueueItem(api, {})).rejects.toThrow()
    expect(queries.length).toBeLessThan(4)
  })
})
