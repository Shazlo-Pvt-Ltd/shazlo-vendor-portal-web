import { mockModuleToken } from '@shazlo/mock-vendor-api'
import { describe, expect, it } from 'vitest'
import type { components } from './schema'

type Page = components['schemas']['QueuePageOut']

// The demo-mode mock must answer `GET /v1/admin/queue` in the shape vendor-api's openapi.json
// declares (QueuePageOut), or the screen would work on the mock and break on the real service.
const token = mockModuleToken({ id: 'a1', name: 'Admin' }, Math.floor(Date.now() / 1000) + 3600)
const get = async (query = ''): Promise<{ status: number; body: Page }> => {
  const res = await fetch(`http://mock.test/v1/admin/queue${query}`, { headers: { authorization: `Bearer ${token}` } })
  return { status: res.status, body: (await res.json()) as Page }
}

const PAGE_KEYS = ['counts', 'items', 'limit', 'next_after', 'offset', 'total', 'vendors']
const ITEM_KEYS = ['change', 'detail', 'id', 'kind', 'resubmission', 'subject_id', 'submitted_at', 'thumbnail_url', 'title', 'vendor']

describe('mock vendor-api: GET /v1/admin/queue', () => {
  it('has the page shape of QueuePageOut and the item shape of QueueItemOut', async () => {
    const { status, body } = await get()
    expect(status).toBe(200)
    expect(Object.keys(body).sort()).toEqual(PAGE_KEYS)
    expect(Object.keys(body.counts).sort()).toEqual(['all', 'application', 'brand_page', 'product'])
    expect(body.items.length).toBeGreaterThan(0)
    for (const item of body.items) {
      expect(Object.keys(item).sort()).toEqual(ITEM_KEYS)
      expect(Object.keys(item.vendor).sort()).toEqual(['id', 'name'])
    }
    expect(body.limit).toBe(50)
    expect(body.offset).toBe(0)
    expect(body.total).toBe(body.counts.all)
  })

  it('uses UUID vendor ids, which is all vendor-api accepts in the vendor filter (it answers 422 otherwise)', async () => {
    const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
    const { body } = await get('?limit=100')
    const ids = [...body.items.map((i) => i.vendor.id), ...body.vendors.map((v) => v.id)]
    expect(ids.length).toBeGreaterThan(0)
    for (const id of ids) expect(id).toMatch(UUID)
    // and the mock accepts such an id as the filter
    const filtered = await get(`?vendor=${ids[0]}`)
    expect(filtered.status).toBe(200)
    expect(filtered.body.items.every((i) => i.vendor.id === ids[0])).toBe(true)
  })

  it('pages: no item repeats or is skipped, and counts do not follow the page', async () => {
    const first = await get('?limit=5&offset=0')
    const second = await get('?limit=5&offset=5')
    const third = await get('?limit=5&offset=10')
    const ids = [...first.body.items, ...second.body.items, ...third.body.items].map((i) => i.id)
    expect(new Set(ids).size).toBe(ids.length)
    expect(ids.length).toBe(first.body.total)
    expect(second.body.counts).toEqual(first.body.counts)
    expect(second.body.vendors).toEqual(first.body.vendors)
  })

  it('rejects a page size or offset the real service rejects, in the error envelope', async () => {
    for (const bad of ['?limit=0', '?limit=101', '?offset=-1', '?limit=abc', `?q=${'x'.repeat(201)}`]) {
      const res = await get(bad)
      expect(res.status, bad).toBe(422)
      expect(Object.keys((res.body as unknown as { error: object }).error)).toEqual(expect.arrayContaining(['code', 'message', 'request_id']))
    }
  })

  it('rejects a vendor filter that is not a UUID, as vendor-api does, naming the query parameter (#336)', async () => {
    for (const bad of ['v_kalki', 'kalki', '5a2e0000-0000-4000-8000-00000000000', '5a2e0000-0000-4000-8000-0000000000001', "' OR 1=1 --"]) {
      const res = await get(`?vendor=${encodeURIComponent(bad)}`)
      expect(res.status, bad).toBe(422)
      const { error } = res.body as unknown as { error: { code: string; details: { loc: string[] }[] } }
      expect(error.code).toBe('validation_error')
      expect(error.details.map((d) => d.loc)).toEqual([['query', 'vendor']])
    }
    // A well-formed id of no vendor is not an error: just nothing of theirs waits.
    const none = await get('?vendor=5a2e0000-0000-4000-8000-00000000ffff')
    expect(none.status).toBe(200)
    expect(none.body.items).toEqual([])
    // Upper case is a UUID too (vendor-api reads it with uuid.UUID).
    const kalki = (await get()).body.vendors.find((v) => v.name === 'Kalki Studio')!
    const upper = await get(`?vendor=${kalki.id.toUpperCase()}`)
    expect(upper.status).toBe(200)
    expect(upper.body.items.length).toBeGreaterThan(0)
    expect(upper.body.items.every((i) => i.vendor.id === kalki.id)).toBe(true)
  })

  it('names the query parameter in loc for every filter it refuses, as vendor-api does', async () => {
    for (const [bad, field] of [['?limit=0', 'limit'], ['?offset=-1', 'offset'], [`?q=${'x'.repeat(201)}`, 'q']] as const) {
      const { error } = (await get(bad)).body as unknown as { error: { details: { loc: string[] }[] } }
      expect(error.details.map((d) => d.loc), bad).toEqual([['query', field]])
    }
  })

  it('needs a token', async () => {
    const res = await fetch('http://mock.test/v1/admin/queue')
    expect(res.status).toBe(401)
  })
})

describe('mock vendor-api: the queue cursor', () => {
  it.each(['oldest', 'newest'])('walks every item once, %s first, while items are decided between pages', async (sort) => {
    const everything = (await get(`?sort=${sort}&limit=100`)).body.items.map((i) => i.id)
    const seen: string[] = []
    let after = ''
    for (;;) {
      const { body } = await get(`?sort=${sort}&limit=3${after}`)
      seen.push(...body.items.map((i) => i.id))
      if (!after) {
        const product = body.items.find((i) => i.kind === 'product')!
        const res = await fetch(`http://mock.test/v1/admin/reviews/${product.id}/reject`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ version: product.resubmission + 1, reason: 'Not this one.' }) })
        expect(res.status).toBe(200)
      }
      if (body.next_after === null) break
      after = `&after=${body.next_after}`
    }
    expect(seen).toEqual(everything)
  })

  it('answers 422 for a cursor it did not give, and for a cursor with an offset', async () => {
    const { body } = await get('?limit=2')
    for (const bad of ['?after=', '?after=nonsense', `?after=${body.next_after}&offset=0`]) expect((await get(bad)).status, bad).toBe(422)
  })

  it('leaves out a suspended vendor’s items', async () => {
    const before = (await get('?limit=100')).body
    const vendor = before.items.find((i) => i.kind === 'product')!.vendor.id
    await fetch(`http://mock.test/v1/admin/vendors/${vendor}/suspend`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ reason: 'Counterfeit complaints.' }) })
    const after = (await get('?limit=100')).body
    expect(after.items.some((i) => i.vendor.id === vendor)).toBe(false)
    expect(after.vendors.some((v) => v.id === vendor)).toBe(false)
    expect(after.total).toBeLessThan(before.total)
    expect(after.counts.all).toBe(after.total)
  })
})
