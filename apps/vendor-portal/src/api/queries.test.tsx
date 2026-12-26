import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook, waitFor } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { DEMO_LOGIN, DEMO_STAFF, REASONS } from '../mocks/db'
import { decideCommission } from '../mocks/handlers'
import type { SessionStore } from '../session/store'
import { createVendorSessionStore } from '../session/vendorSession'
import { validApplication } from '../test/fixtures'
import { setupMockApi } from '../test/server'
import { signInDemoUser } from '../test/session'
import { ApiError } from './errors'
import { getApiClient } from './instance'
import { setAccessTokenProvider } from './session'
import {
  useAddProductImage,
  useBrandPage,
  useCommission,
  useIfsc,
  useSaveSizeChart,
  useStoreDetails,
  useUploadImage,
  useBulkProducts,
  useCommitImport,
  useCreateProduct,
  useImportJob,
  useInviteUser,
  useMe,
  useProduct,
  useProducts,
  useProposeCommission,
  useReviews,
  useSaveBrandDraft,
  useSaveStoreSection,
  useSetUserDisabled,
  useSignUp,
  useStartImport,
  useSubmissions,
  useSubmitBrandPage,
  useSubmitProduct,
  useSummary,
  useTeam,
  useUpdateProduct,
  useVerifyEmail,
} from './queries'

// The hooks against the mock vendor-api, through main's real client and session: every request
// leaves through createApiClient with the access token, and is answered by src/mocks.

const { db, server } = setupMockApi({ now: () => new Date() })

/** Every request the hooks make from now on (the mock still answers them). */
function recordRequests() {
  const log: URL[] = []
  server.use(
    http.all('*', ({ request }) => {
      log.push(new URL(request.url))
    }),
  )
  const isList = (u: URL) => u.pathname === '/v1/vendor/products' && u.searchParams.get('limit') !== '1'
  return {
    /** Product list pages (not the `limit=1` counts). */
    lists: () => log.filter(isList),
    /** Single products read in full. */
    details: () => log.filter((u) => /^\/v1\/vendor\/products\/[0-9a-f-]{36}$/.test(u.pathname)),
  }
}
let store: SessionStore | undefined

afterEach(() => {
  store?.close()
  store = undefined
})

function setup() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  return { queryClient, wrapper }
}

async function signedIn(credentials = DEMO_LOGIN) {
  store = await signInDemoUser(credentials)
  return setup()
}

const bySku = (sku: string) => db().products.find((p) => p.sku === sku)!
// vendor-api adds no product before a payout is saved (409 payout_required).
const savePayout = () => {
  for (const store of db().stores.values()) store.payout = { method: 'upi', upi_id: 'kalki@okhdfcbank' }
}

describe('reads', () => {
  it('a reader that goes away does not cancel what the others share', async () => {
    const { wrapper } = await signedIn()
    // Strict mode mounts, unmounts and mounts again: the first read is cancelled under way.
    const { result } = renderHook(() => ({ me: useMe(), store: useStoreDetails() }), { wrapper, reactStrictMode: true })
    await waitFor(() => expect(result.current.me.isSuccess).toBe(true))
    expect(result.current.store.isSuccess).toBe(true)
    expect(result.current.me.data?.vendor.commission_bps).toBe(1200)
  })

  it('useMe puts the session, store details, brand page and counts together', async () => {
    const { wrapper } = await signedIn()
    const { result } = renderHook(() => useMe(), { wrapper })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(result.current.data).toMatchObject({
      vendor: { brand_name: 'Kalki Studio', status: 'approved', commission_bps: 1200, commission: { state: 'agreed', agreed_bps: 1200 } },
      user: { name: 'Kiran Shah', email: DEMO_LOGIN.email },
      role: 'vendor_owner',
      setup: { brand_page: true, first_product: true, store_details: false, live_products: 18, live_target: 10 },
    })
  })

  it('useProducts gives Build 2\'s rows (photo, price, stock) and the counts', async () => {
    const { wrapper } = await signedIn()
    const { result } = renderHook(() => useProducts({ limit: 10 }), { wrapper })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    const page = result.current.data!
    expect(page.counts).toEqual({ all: 27, approved: 18, pending_review: 4, rejected: 2, draft: 3, archived: 0 })
    expect(page.total).toBe(27)
    expect(page.items).toHaveLength(10)
    expect(page.next_cursor).toBe('10')
    const kurta = page.items.find((p) => p.sku === 'KS-AJR-014')!
    expect(kurta).toMatchObject({ title: 'Ajrakh Block-Print Kurta', category: 'Kurtas', status: 'rejected', price_paise: 249900, mrp_paise: 299900, stock: 28, main_colour: 'Indigo' })
    expect(kurta.thumbnail_url).toMatch(/^blob:/)
  })

  it('filters and sorts what vendor-api cannot, here', async () => {
    const { wrapper } = await signedIn()
    const { result } = renderHook(() => useProducts({ stock: 'out', limit: 10 }), { wrapper })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(result.current.data!.items.map((p) => p.sku)).toEqual(['KS-CHK-018'])
    const sorted = renderHook(() => useProducts({ status: 'approved', sort: 'price_desc', limit: 3 }), { wrapper })
    await waitFor(() => expect(sorted.result.current.isSuccess).toBe(true))
    expect(sorted.result.current.data!.items.map((p) => p.price_paise)).toEqual([599900, 449900, 349900])
    expect(sorted.result.current.data!.total).toBe(18)
  })

  it('useProduct shows a live product with a change in review', async () => {
    const { wrapper } = await signedIn()
    const { result } = renderHook(() => useProduct(bySku('KS-HCS-003').id), { wrapper })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(result.current.data).toMatchObject({ status: 'approved', edit_in_review: true, price_paise: 119900, review: { state: 'waiting' } })
  })

  it('useReviews links each decision to its product, with the reason', async () => {
    const { wrapper } = await signedIn()
    const { result } = renderHook(() => useReviews('rejected'), { wrapper })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    const page = result.current.data!
    expect(page.counts).toEqual({ all: 26, waiting: 5, rejected: 2, approved: 19 })
    const kurta = page.items.find((i) => i.subject.detail === 'KS-AJR-014')!
    expect(kurta).toMatchObject({ state: 'rejected', reason: REASONS['KS-AJR-014'], subject: { type: 'product', id: bySku('KS-AJR-014').id } })
    expect(kurta.subject.thumbnail_url).toMatch(/^blob:/)
  })

  it('useReviews finds the decisions behind a big import, and says when there are older ones', async () => {
    const { wrapper } = await signedIn()
    const product = bySku('KS-DAB-042')
    for (let i = 0; i < 130; i++) {
      db().submissions.push({ id: `0b0f3c1e-0000-4000-8000-${String(i).padStart(12, '0')}`, vendor_id: product.vendor_id, subject: 'product', product_id: product.id, was_live: false, sku: product.sku, title: `Import ${i}`, version: 1, status: 'pending', reason: null, submitted_at: new Date(Date.now() - i * 1000).toISOString(), decided_at: null })
    }
    const decided = renderHook(() => useReviews('decided', 20), { wrapper })
    await waitFor(() => expect(decided.result.current.isSuccess).toBe(true))
    expect(decided.result.current.data!.items).toHaveLength(20)
    expect(decided.result.current.data!.items.every((item) => item.state !== 'waiting')).toBe(true)
    // 21 decisions in all.
    expect(decided.result.current.data!.older).toBe(true)
    // Everything newer comes along, to tell a rejection that was answered already.
    expect(decided.result.current.data!.newest.length).toBeGreaterThanOrEqual(150)

    const rejected = renderHook(() => useReviews('rejected'), { wrapper })
    await waitFor(() => expect(rejected.result.current.isSuccess).toBe(true))
    expect(rejected.result.current.data!.items).toHaveLength(2)
    expect(rejected.result.current.data!.older).toBe(false)
  })

  it('useSummary counts what waits and what was sent back', async () => {
    const { wrapper } = await signedIn()
    const { result } = renderHook(() => useSummary(), { wrapper })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(result.current.data).toMatchObject({ reviews_waiting: 5, sent_back: 2, products: { all: 27 } })
    expect(result.current.data!.oldest_waiting_hours).toBeGreaterThanOrEqual(29)
  })

  it('useSubmissions is main\'s list, newest first', async () => {
    const { wrapper } = await signedIn()
    const { result } = renderHook(() => useSubmissions({ status: 'pending', limit: 2 }), { wrapper })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(result.current.data!.total).toBe(5)
    expect(result.current.data!.items).toHaveLength(2)
    expect(result.current.data!.items[0]).toMatchObject({ status: 'pending', subject: 'product' })
  })
})

describe('products', () => {
  it('creates a draft with a portal-made code, saves Build 2\'s fields and reads them back', async () => {
    savePayout()
    const { wrapper } = await signedIn()
    const create = renderHook(() => useCreateProduct(), { wrapper })
    let id = ''
    await act(async () => {
      id = (await create.result.current.mutateAsync({ title: 'Kala Cotton Kurta' })).id
    })
    expect(db().products.find((p) => p.id === id)?.sku).toMatch(/^P-/)
    const update = renderHook(() => useUpdateProduct(id), { wrapper })
    await act(async () => {
      await update.result.current.mutateAsync({ category: 'Kurtas', gender: 'Women', material: 'Kala cotton', main_colour: 'Indigo', other_colours: ['Red'], variants: [{ size: 'M', sku: '', stock: 4 }], price_paise: 189900 })
    })
    const saved = db().products.find((p) => p.id === id)!.working!.content
    expect(saved).toMatchObject({ category: 'kurtas', gender: 'women', fabric: 'Kala cotton', main_colour: 'Indigo', other_colours: ['Red'] })
    expect(saved.variants).toMatchObject([{ size: 'M', stock: 4, price_paise: 189900 }])
    const read = renderHook(() => useProduct(id), { wrapper })
    await waitFor(() => expect(read.result.current.data?.material).toBe('Kala cotton'))
  })

  it('a refused submit lists every missing requirement under the editor\'s keys', async () => {
    const { wrapper } = await signedIn()
    const submit = renderHook(() => useSubmitProduct(bySku('KS-KAL-011').id), { wrapper })
    let error: unknown
    await act(async () => {
      error = await submit.result.current.mutateAsync().catch((e: unknown) => e)
    })
    expect(error).toBeInstanceOf(ApiError)
    expect((error as ApiError).code).toBe('product_incomplete')
    expect(Object.keys((error as ApiError).fields)).toEqual(['gender', 'main_colour', 'material', 'description', 'photos', 'tryon', 'variants', 'price_paise', 'store_details'])
  })

  it('uploads a photo through sign → Cloudinary → register and puts it in its slot', async () => {
    const { wrapper } = await signedIn()
    const id = bySku('KS-AJR-014').id
    const add = renderHook(() => useAddProductImage(id), { wrapper })
    let product: Awaited<ReturnType<typeof add.result.current.mutateAsync>> | undefined
    await act(async () => {
      product = await add.result.current.mutateAsync({ file: new File(['jpeg-bytes'], 'back.jpg', { type: 'image/jpeg' }), angle: 'back' })
    })
    expect(product!.images.filter((i) => i.angle === 'back')).toHaveLength(1)
    const back = product!.images.find((i) => i.angle === 'back')!
    expect(db().assets.get(back.id)).toMatchObject({ status: 'ready', kind: 'product_image' })
  })

  it('reports a photo upload\'s progress, and a cancelled one adds nothing', async () => {
    const { wrapper } = await signedIn()
    const id = bySku('KS-AJR-014').id
    const add = renderHook(() => useAddProductImage(id), { wrapper })
    const progress: number[] = []
    await act(async () => {
      await add.result.current.mutateAsync({ file: new File(['jpeg-bytes'], 'back.jpg', { type: 'image/jpeg' }), angle: 'back', onProgress: (f) => progress.push(f) })
    })
    expect(progress[0]).toBe(0)
    expect(progress.at(-1)).toBe(1)

    const before = db().products.find((p) => p.id === id)!.working!.content.images.length
    const cancel = new AbortController()
    cancel.abort()
    let error: unknown
    await act(async () => {
      error = await add.result.current.mutateAsync({ file: new File(['jpeg-bytes'], 'worn.jpg', { type: 'image/jpeg' }), angle: 'extra', signal: cancel.signal }).catch((e: unknown) => e)
    })
    expect(error).toBeInstanceOf(DOMException)
    expect((error as DOMException).name).toBe('AbortError')
    expect(db().products.find((p) => p.id === id)!.working!.content.images).toHaveLength(before)
  })
})

describe('after a change', () => {
  it('the list shows fresh counts once a product is archived or sent', async () => {
    const { wrapper } = await signedIn()
    const list = renderHook(() => useProducts({ status: 'approved' }), { wrapper })
    await waitFor(() => expect(list.result.current.data?.counts).toMatchObject({ approved: 18, archived: 0 }))
    const bulk = renderHook(() => useBulkProducts(), { wrapper })
    await act(async () => {
      await bulk.result.current.mutateAsync({ action: 'archive', ids: [bySku('KS-BDN-022').id] })
    })
    await waitFor(() => expect(list.result.current.data?.counts).toMatchObject({ approved: 17, archived: 1 }))
    expect(list.result.current.data?.items).toHaveLength(17)
  })
})

describe('store details, commission and the brand page', () => {
  it('saving the payout completes the store details and Home\'s setup', async () => {
    const { wrapper } = await signedIn()
    const me = renderHook(() => useMe(), { wrapper })
    await waitFor(() => expect(me.result.current.data?.setup.store_details).toBe(false))
    const save = renderHook(() => useSaveStoreSection(), { wrapper })
    let details: Awaited<ReturnType<typeof save.result.current.mutateAsync>> | undefined
    await act(async () => {
      details = await save.result.current.mutateAsync({ section: 'payout', body: { method: 'bank', holder_name: 'Kalki Studio LLP', account_number: '5010 0123 4567 4821', ifsc: 'hdfc0001234', current_password: DEMO_LOGIN.password } })
    })
    expect(details).toMatchObject({ complete: true, missing: [], payout: { method: 'bank', bank_name: 'HDFC Bank', account_last4: '4821' } })
    await waitFor(() => expect(me.result.current.data?.setup.store_details).toBe(true))
  })

  it('changing the payout needs the owner\'s password: a wrong one is refused and changes nothing (#381)', async () => {
    const { wrapper } = await signedIn()
    const bodies: Record<string, unknown>[] = []
    server.events.on('request:start', ({ request }) => {
      if (request.method === 'PUT' && request.url.endsWith('/v1/vendor/store-details/payout')) void request.clone().json().then((b) => bodies.push(b as Record<string, unknown>))
    })
    const save = renderHook(() => useSaveStoreSection(), { wrapper })
    const upi = { method: 'upi', upi_id: 'kiran@okhdfcbank' } as const
    let wrong: unknown
    let missing: unknown
    await act(async () => {
      wrong = await save.result.current.mutateAsync({ section: 'payout', body: { ...upi, current_password: 'not-my-password' } }).catch((e: unknown) => e)
      missing = await save.result.current.mutateAsync({ section: 'payout', body: upi } as never).catch((e: unknown) => e)
    })
    server.events.removeAllListeners()
    expect(wrong).toMatchObject({ status: 400, code: 'invalid_current_password' })
    expect(missing).toMatchObject({ status: 422 })
    expect(Object.keys((missing as ApiError).fields)).toEqual(['current_password'])
    expect([...db().stores.values()][0]!.payout).toBeNull()
    await waitFor(() => expect(bodies[0]).toEqual({ ...upi, current_password: 'not-my-password' }))

    await act(async () => {
      await save.result.current.mutateAsync({ section: 'payout', body: { ...upi, current_password: DEMO_LOGIN.password } })
    })
    // The password is checked, never kept with the payout.
    expect([...db().stores.values()][0]!.payout).toEqual({ method: 'upi', upi_id: 'kiran@okhdfcbank' })
  })

  it('a section\'s 422 is keyed like the section body', async () => {
    const { wrapper } = await signedIn()
    const save = renderHook(() => useSaveStoreSection(), { wrapper })
    let error: unknown
    await act(async () => {
      error = await save.result.current.mutateAsync({ section: 'delivery', body: { mode: 'shazlo', pickup_address: { line1: '', area: 'Ambawadi', city: 'Ahmedabad', pin: '012' } } }).catch((e: unknown) => e)
    })
    expect(Object.keys((error as ApiError).fields).sort()).toEqual(['pickup_address.line1', 'pickup_address.pin'])
  })

  it('proposing a commission keeps the agreed rate until Shazlo decides', async () => {
    const { wrapper } = await signedIn()
    const propose = renderHook(() => useProposeCommission(), { wrapper })
    await act(async () => {
      await propose.result.current.mutateAsync(1000)
    })
    const me = renderHook(() => useMe(), { wrapper })
    await waitFor(() => expect(me.result.current.data?.vendor.commission).toMatchObject({ state: 'proposed', agreed_bps: 1200, proposed_bps: 1000 }))
  })

  it('the brand page has the live version, the draft and what changed; saving and sending work', async () => {
    const { wrapper } = await signedIn()
    const page = renderHook(() => useBrandPage(), { wrapper })
    await waitFor(() => expect(page.result.current.isSuccess).toBe(true))
    expect(page.result.current.data).toMatchObject({ changed_fields: ['cover_url', 'story'], review: { state: 'approved' }, live: { based_in: 'Ahmedabad, Gujarat', instagram: '@kalki.studio' } })
    const save = renderHook(() => useSaveBrandDraft(), { wrapper })
    await act(async () => {
      await save.result.current.mutateAsync({ ...page.result.current.data!.draft!, story: 'Indigo, always.' })
    })
    const saved = db().brands.values().next().value!.find((v) => v.state === 'draft')!.content
    expect(saved.about).toBe('Indigo, always.')
    // The brand page has no tagline: a save clears the one the seed's draft still had.
    expect(saved.tagline).toBeNull()
    expect(page.result.current.data!.draft).not.toHaveProperty('tagline')
    const submit = renderHook(() => useSubmitBrandPage(), { wrapper })
    let after: Awaited<ReturnType<typeof submit.result.current.mutateAsync>> | undefined
    await act(async () => {
      after = await submit.result.current.mutateAsync()
    })
    expect(after!.review.state).toBe('waiting')
  })
})

describe('bulk import', () => {
  beforeEach(savePayout)

  it('checks the file first, then makes the drafts and names them for the photos', async () => {
    const { wrapper } = await signedIn()
    const csv = [
      'product_name,gender,product_type,main_colour,other_colours,selling_price,sizes_stock,description,material,mrp',
      'Relaxed Linen Shirt,Men,Shirts,Beige,White,1899,"S:4, M:6",Washed linen.,100% linen,2499',
      'Broken Row,Men,Spacesuits,Beige,,1899,"S:4",Nope.,Linen,',
    ].join('\n')
    const start = renderHook(() => useStartImport(), { wrapper })
    let jobId = ''
    await act(async () => {
      jobId = (await start.result.current.mutateAsync(new File([csv], 'products.csv', { type: 'text/csv' }))).job_id
    })
    const job = renderHook(() => useImportJob(jobId), { wrapper })
    await waitFor(() => expect(job.result.current.data?.status).toBe('ready'))
    expect(job.result.current.data).toMatchObject({ total_rows: 2, ok_rows: 1, ok_products: 1, error_rows: 1, errors: [{ row: 3, field: 'product_type', column: 'Product type' }] })
    expect(db().products.some((p) => p.working?.content.title === 'Relaxed Linen Shirt')).toBe(false)
    const commit = renderHook(() => useCommitImport(), { wrapper })
    // The report names the drafts: none of them is read back one by one.
    const reads: string[] = []
    const listener = ({ request }: { request: Request }) => {
      if (request.method === 'GET') reads.push(new URL(request.url).pathname)
    }
    server.events.on('request:start', listener)
    onTestFinished(() => server.events.removeListener('request:start', listener))
    let made: Awaited<ReturnType<typeof commit.result.current.mutateAsync>> | undefined
    await act(async () => {
      made = await commit.result.current.mutateAsync(jobId)
    })
    expect(made).toMatchObject({ created: 1, products: [{ title: 'Relaxed Linen Shirt' }] })
    expect(reads.filter((path) => path.startsWith('/v1/vendor/products/'))).toEqual([])
  })

  it('a file without the template\'s columns is a failed check, not an error', async () => {
    const { wrapper } = await signedIn()
    const start = renderHook(() => useStartImport(), { wrapper })
    let jobId = ''
    await act(async () => {
      jobId = (await start.result.current.mutateAsync(new File(['name,price\nShirt,100'], 'wrong.csv', { type: 'text/csv' }))).job_id
    })
    const job = renderHook(() => useImportJob(jobId), { wrapper })
    await waitFor(() => expect(job.result.current.data?.status).toBe('failed'))
    expect(job.result.current.data!.errors[0]!.message).toMatch(/no column named/)
  })
})

describe('team', () => {
  it('lists the team, invites someone and turns a user off', async () => {
    const { wrapper } = await signedIn()
    const team = renderHook(() => useTeam(), { wrapper })
    await waitFor(() => expect(team.result.current.data).toHaveLength(3))
    const invite = renderHook(() => useInviteUser(), { wrapper })
    await act(async () => {
      await invite.result.current.mutateAsync('new.person@kalkistudio.in')
    })
    await waitFor(() => expect(team.result.current.data).toHaveLength(4))
    const meera = team.result.current.data!.find((u) => u.email === DEMO_STAFF.email)!
    const toggle = renderHook(() => useSetUserDisabled(), { wrapper })
    await act(async () => {
      await toggle.result.current.mutateAsync({ userId: meera.id, disabled: true })
    })
    await waitFor(() => expect(team.result.current.data!.find((u) => u.id === meera.id)?.status).toBe('disabled'))
  })

  it('is for owners only', async () => {
    const { wrapper } = await signedIn(DEMO_STAFF)
    const team = renderHook(() => useTeam(), { wrapper })
    await waitFor(() => expect(team.result.current.isError).toBe(true))
    expect(team.result.current.error).toMatchObject({ status: 403, code: 'forbidden' })
  })
})

describe('list rows that carry their own fields', () => {
  it('a list of 18 products is one request, with no product read in full', async () => {
    const { wrapper } = await signedIn()
    const requests = recordRequests()
    const { result } = renderHook(() => useProducts({ status: 'approved', limit: 25 }), { wrapper })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(result.current.data!.items).toHaveLength(18)
    expect(requests.lists()).toHaveLength(1)
    expect(requests.details()).toHaveLength(0)
    const shirt = result.current.data!.items.find((p) => p.sku === 'KS-HCS-003')!
    expect(shirt).toMatchObject({ edit_in_review: true, price_paise: 119900, stock: 22, main_colour: 'Rust' })
    expect(shirt.thumbnail_url).toMatch(/^blob:/)
  })

  it('filters by gender and sold-out stock, and sorts by price, on the server in one request each', async () => {
    const { wrapper } = await signedIn()
    const requests = recordRequests()
    const unisex = renderHook(() => useProducts({ gender: 'Unisex', limit: 25 }), { wrapper })
    await waitFor(() => expect(unisex.result.current.isSuccess).toBe(true))
    expect(unisex.result.current.data!.items.map((p) => p.sku).sort()).toEqual(['KS-HCS-003', 'KS-KHD-015', 'KS-KMJ-007', 'KS-KNT-012'])
    const out = renderHook(() => useProducts({ stock: 'out', limit: 25 }), { wrapper })
    await waitFor(() => expect(out.result.current.isSuccess).toBe(true))
    expect(out.result.current.data!.items.map((p) => p.sku)).toEqual(['KS-CHK-018'])
    const sorted = renderHook(() => useProducts({ status: 'approved', sort: 'price_desc', limit: 3 }), { wrapper })
    await waitFor(() => expect(sorted.result.current.isSuccess).toBe(true))
    expect(sorted.result.current.data!.items.map((p) => p.price_paise)).toEqual([599900, 449900, 349900])
    expect(sorted.result.current.data!.total).toBe(18)
    const lists = requests.lists()
    expect(lists).toHaveLength(3)
    expect(lists[0]!.searchParams.get('gender')).toBe('unisex')
    expect(lists[1]!.searchParams.get('in_stock')).toBe('false')
    expect(lists[2]!.searchParams.get('sort')).toBe('price_desc')
    expect(requests.details()).toHaveLength(0)
  })

  it('works out "low stock" from the rows, without reading any product in full', async () => {
    const { wrapper } = await signedIn()
    const requests = recordRequests()
    const { result } = renderHook(() => useProducts({ stock: 'low', limit: 25 }), { wrapper })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(result.current.data!.items.map((p) => p.sku).sort()).toEqual(['KS-JMD-005', 'KS-KLM-002'])
    expect(result.current.data!.total).toBe(2)
    expect(requests.details()).toHaveLength(0)
    expect(requests.lists()[0]!.searchParams.get('in_stock')).toBe('true')
  })
})

describe('decisions that name their product', () => {
  it('link to the product without reading the product list', async () => {
    const { wrapper } = await signedIn()
    const requests = recordRequests()
    const { result } = renderHook(() => useReviews('rejected'), { wrapper })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(result.current.data!.items.find((i) => i.subject.detail === 'KS-KMJ-007')!.subject.id).toBe(bySku('KS-KMJ-007').id)
    expect(requests.lists()).toHaveLength(0)
  })

})

describe('too many product saves', () => {
  /** vendor-api refuses the next `times` calls to `path`, one second each unless told otherwise; counts every call. */
  function busy(method: 'post' | 'put', path: string, times: number, seconds = 1) {
    const seen: number[] = []
    server.use(
      http[method](`*/v1/vendor/products${path}`, () => {
        seen.push(Date.now())
        if (seen.length > times) return undefined
        return HttpResponse.json({ error: { code: 'rate_limited', message: 'Too many requests. Try again later.' } }, { status: 429, headers: { 'Retry-After': String(seconds) } })
      }),
    )
    return seen
  }

  it('an autosave is held for Retry-After and then saved', async () => {
    const { wrapper } = await signedIn()
    const kurta = bySku('KS-DAB-042')
    const seen = busy('put', `/${kurta.id}`, 2)
    const update = renderHook(() => useUpdateProduct(kurta.id), { wrapper })
    await act(async () => {
      await update.result.current.mutateAsync({ material: 'Cotton mul' })
    })
    expect(kurta.working?.content.fabric).toBe('Cotton mul')
    expect(seen).toHaveLength(3)
    expect(seen[1]! - seen[0]!).toBeGreaterThanOrEqual(990)
  })

  it('a new product is held too, and made once', async () => {
    savePayout()
    const { wrapper } = await signedIn()
    const seen = busy('post', '', 1)
    const create = renderHook(() => useCreateProduct(), { wrapper })
    await act(async () => {
      await create.result.current.mutateAsync({ title: 'Kala Cotton Kurta' })
    })
    expect(seen).toHaveLength(2)
    expect(db().products.filter((p) => p.working?.content.title === 'Kala Cotton Kurta')).toHaveLength(1)
  })

  it('a held save is dropped once the seller has signed out', async () => {
    const { wrapper } = await signedIn()
    const kurta = bySku('KS-DAB-042')
    const seen = busy('put', `/${kurta.id}`, 5)
    const update = renderHook(() => useUpdateProduct(kurta.id), { wrapper })
    let held: Promise<unknown>
    act(() => {
      held = update.result.current.mutateAsync({ material: 'Cotton mul' }).catch((e: unknown) => e)
    })
    await waitFor(() => expect(seen).toHaveLength(1))
    setAccessTokenProvider(() => null)
    await act(async () => {
      expect(await held).toMatchObject({ status: 429 })
    })
    expect(seen).toHaveLength(1)
  })

  /** Another tab signs in as `credentials`, and this one missed it: its next renewal brings that session. */
  async function renewAs(credentials: typeof DEMO_LOGIN) {
    await getApiClient().POST('/v1/auth/login', { body: credentials })
    await act(async () => {
      await store!.renew()
    })
  }

  it('a held save is dropped once the session is someone else\'s, and goes on after a renewal of the same one', async () => {
    const { wrapper } = await signedIn()
    const kurta = bySku('KS-DAB-042')
    const seen = busy('put', `/${kurta.id}`, 1)
    const update = renderHook(() => useUpdateProduct(kurta.id), { wrapper })
    const save = (material: string) => update.result.current.mutateAsync({ material }).catch((e: unknown) => e)
    let held: Promise<unknown>
    act(() => {
      held = save('Cotton mul')
    })
    await waitFor(() => expect(seen).toHaveLength(1))
    await renewAs(DEMO_LOGIN)
    await act(async () => {
      expect(await held).toMatchObject({ material: 'Cotton mul' })
    })

    const again = busy('put', `/${kurta.id}`, 1)
    act(() => {
      held = save('Khadi')
    })
    await waitFor(() => expect(again).toHaveLength(1))
    await renewAs(DEMO_STAFF)
    await act(async () => {
      expect(await held).toMatchObject({ status: 429 })
    })
    expect(again).toHaveLength(1)
    expect(kurta.working?.content.fabric).toBe('Cotton mul')
  })

  it('several products stop at the one that was held when the session became someone else\'s', async () => {
    const { wrapper } = await signedIn()
    const [first, second, third] = ['KS-BDN-022', 'KS-DAB-042', 'KS-AJR-014'].map((sku) => bySku(sku).id)
    const deleted: string[] = []
    server.use(
      http.delete('*/v1/vendor/products/:id', ({ params }) => {
        deleted.push(String(params.id))
        return params.id === first
          ? new HttpResponse(null, { status: 204 })
          : HttpResponse.json({ error: { code: 'rate_limited', message: 'Too many requests. Try again later.' } }, { status: 429, headers: { 'Retry-After': '1' } })
      }),
    )
    const bulk = renderHook(() => useBulkProducts(), { wrapper })
    let held: ReturnType<typeof bulk.result.current.mutateAsync>
    act(() => {
      held = bulk.result.current.mutateAsync({ action: 'archive', ids: [first!, second!, third!] })
    })
    await waitFor(() => expect(deleted).toHaveLength(2))
    await renewAs(DEMO_STAFF)
    await act(async () => {
      expect((await held).results.map((r) => [r.id, r.ok])).toEqual([[first, true], [second, false], [third, false]])
    })
    expect(deleted).not.toContain(third)
  })

  it('a photo cancelled while its save is held is not added', async () => {
    const { wrapper } = await signedIn()
    const { id, working } = bySku('KS-AJR-014')
    const before = working!.content.images.length
    const seen = busy('put', `/${id}`, 1)
    const add = renderHook(() => useAddProductImage(id), { wrapper })
    const cancel = new AbortController()
    let held: Promise<unknown>
    act(() => {
      held = add.result.current.mutateAsync({ file: new File(['jpeg-bytes'], 'worn.jpg', { type: 'image/jpeg' }), angle: 'extra', signal: cancel.signal }).catch((e: unknown) => e)
    })
    await waitFor(() => expect(seen).toHaveLength(1))
    cancel.abort()
    await act(async () => {
      expect(await held).toMatchObject({ name: 'AbortError' })
    })
    expect(seen).toHaveLength(1)
    expect(bySku('KS-AJR-014').working!.content.images).toHaveLength(before)
  })

  it('the browser warns before the tab closes until the last held save is through', async () => {
    const { wrapper } = await signedIn()
    const warns = () => !window.dispatchEvent(new Event('beforeunload', { cancelable: true }))
    const [quick, slow] = [bySku('KS-DAB-042').id, bySku('KS-AJR-014').id]
    const firstSaves = busy('put', `/${quick}`, 1)
    const secondSaves = busy('put', `/${slow}`, 1, 3)
    const one = renderHook(() => useUpdateProduct(quick), { wrapper })
    const two = renderHook(() => useUpdateProduct(slow), { wrapper })
    expect(warns()).toBe(false)
    let saves: Promise<unknown>[] = []
    act(() => {
      saves = [one.result.current.mutateAsync({ material: 'Cotton mul' }), two.result.current.mutateAsync({ material: 'Khadi' })]
    })
    await waitFor(() => expect([firstSaves.length, secondSaves.length]).toEqual([1, 1]))
    await waitFor(() => expect(warns()).toBe(true))
    await act(async () => {
      await saves[0]
    })
    expect(warns()).toBe(true)
    await act(async () => {
      await saves[1]
    })
    expect(secondSaves).toHaveLength(2)
    expect(warns()).toBe(false)
  })
})

describe('the refresh', () => {
  it('is finished by the browser though the page goes only on a page load; a held session can still give it up', async () => {
    await signedIn()
    const loading = createVendorSessionStore(() => {})
    const fetched = vi.spyOn(globalThis, 'fetch')
    onTestFinished(() => {
      fetched.mockRestore()
      loading.close()
    })
    await loading.start()
    expect(loading.getSnapshot().status).toBe('signedIn')
    expect(await loading.renew()).toBe(true)
    expect(fetched.mock.calls.map(([request]) => (request as Request).keepalive)).toEqual([true, false])
  })
})

describe('a call that outlives its seller\'s session on this page', () => {
  /** Holds one route until `open()`, then lets the mock (or `answer`) reply. Counts what came. */
  function gate(method: 'get' | 'put' | 'post', path: string, answer?: () => Response) {
    const held = { count: 0, open: () => {} }
    const opened = new Promise<void>((resolve) => {
      held.open = resolve
    })
    server.use(
      http[method](`*${path}`, async () => {
        held.count += 1
        await opened
        return answer?.() as undefined
      }),
    )
    return held
  }

  /** Signs out and in as someone else, without a page load; the cache is cleared as AuthProvider does. */
  async function handOver(queryClient: QueryClient) {
    await act(async () => {
      await store!.logout()
      queryClient.clear()
      await store!.signInWith(async () => (await getApiClient().POST('/v1/auth/login', { body: DEMO_STAFF })).data as never)
    })
    expect(store!.getSnapshot()).toMatchObject({ status: 'signedIn', role: 'staff' })
  }

  it('a save answered later leaves nothing in the next seller\'s cache', async () => {
    const { queryClient, wrapper } = await signedIn()
    const section = gate('put', '/v1/vendor/store-details/contact')
    const proposal = gate('post', '/v1/vendor/commission/proposal')
    const chart = gate('put', '/v1/vendor/size-charts/:group')
    const kurta = bySku('KS-DAB-042')
    const product = gate('put', `/v1/vendor/products/${kurta.id}`)
    const { result } = renderHook(() => ({ section: useSaveStoreSection(), rate: useProposeCommission(), chart: useSaveSizeChart('tops'), product: useUpdateProduct(kurta.id) }), { wrapper })
    let saves: Promise<unknown>
    act(() => {
      saves = Promise.allSettled([
        result.current.section.mutateAsync({ section: 'contact', body: { name: 'A', phone: '9999999999', email: 'a@brand.test' } as never }),
        result.current.rate.mutateAsync(1500),
        result.current.chart.mutateAsync({ measurements: { M: { chest: 102 } }, photo_url: null } as never),
        result.current.product.mutateAsync({ material: 'Cotton mul' }),
      ])
    })
    const held = [section, proposal, chart, product]
    await waitFor(() => expect(held.map((h) => h.count)).toEqual([1, 1, 1, 1]))
    await handOver(queryClient)
    for (const h of held) h.open()
    await act(async () => void (await saves))
    expect(queryClient.getQueryCache().getAll().map((q) => q.queryKey)).toEqual([])
  })

  it('a save of several steps stops before it writes into the next seller\'s account', async () => {
    const { queryClient, wrapper } = await signedIn()
    const { result } = renderHook(() => ({ page: useBrandPage(), save: useSaveBrandDraft(), submit: useSubmitBrandPage() }), { wrapper })
    await waitFor(() => expect(result.current.page.isSuccess).toBe(true))
    const written: string[] = []
    server.use(
      http.put('*/v1/vendor/brand-profile', () => void written.push('put')),
      http.post('*/v1/vendor/brand-profile/submit', () => void written.push('submit')),
    )
    const draft = gate('get', '/v1/vendor/brand-profile')
    let save: Promise<unknown>
    let submit: Promise<unknown>
    act(() => {
      save = result.current.save.mutateAsync(result.current.page.data!.draft ?? result.current.page.data!.live!).catch((e: unknown) => e)
      submit = result.current.submit.mutateAsync().catch((e: unknown) => e)
    })
    await waitFor(() => expect(draft.count).toBe(2))
    await handOver(queryClient)
    draft.open()
    await act(async () => {
      expect(await save).toMatchObject({ status: 401, code: 'session_changed' })
      expect(await submit).toMatchObject({ status: 401, code: 'session_changed' })
    })
    expect(written).toEqual([])
  })

  it('a photo sent to the image host meanwhile is not registered in the next seller\'s account', async () => {
    const { queryClient, wrapper } = await signedIn()
    const sign = gate('post', '/v1/vendor/assets/sign')
    const registered: string[] = []
    server.use(http.post('*/v1/vendor/assets', () => void registered.push('asset')))
    const { result } = renderHook(() => useUploadImage(), { wrapper })
    let upload: Promise<unknown>
    act(() => {
      upload = result.current.mutateAsync({ file: new File(['x'], 'logo.png', { type: 'image/png' }), purpose: 'logo' }).catch((e: unknown) => e)
    })
    await waitFor(() => expect(sign.count).toBe(1))
    await handOver(queryClient)
    sign.open()
    await act(async () => {
      expect(await upload).toBeInstanceOf(Error)
    })
    expect(registered).toEqual([])
  })

  it('a screen that has gone writes nothing more for whoever signed in since', async () => {
    const { queryClient, wrapper } = await signedIn()
    const kurta = bySku('KS-DAB-042')
    const screen = renderHook(() => useUpdateProduct(kurta.id), { wrapper })
    const { mutateAsync } = screen.result.current
    screen.unmount()
    // Left by going to another page: the last edit is still saved.
    await act(async () => {
      expect(await mutateAsync({ material: 'Khadi' })).toMatchObject({ material: 'Khadi' })
    })
    await handOver(queryClient)
    await expect(mutateAsync({ material: 'Linen' })).rejects.toMatchObject({ status: 401, code: 'session_changed' })
  })

  it.each([[401, 'unauthorized'], [403, 'vendor_not_allowed']])('a late %i %s is not repeated with the next seller\'s token and does not end their session', async (status, code) => {
    const { queryClient, wrapper } = await signedIn()
    const post = gate('post', '/v1/vendor/users', () => HttpResponse.json({ error: { code, message: code } }, { status }))
    const { result } = renderHook(() => useInviteUser(), { wrapper })
    let invite: Promise<unknown>
    act(() => {
      invite = result.current.mutateAsync('new@brand.test').catch((e: unknown) => e)
    })
    await waitFor(() => expect(post.count).toBe(1))
    await handOver(queryClient)
    post.open()
    await act(async () => {
      expect(await invite).toMatchObject({ status, code })
    })
    expect(post.count).toBe(1)
    expect(store!.getSnapshot()).toMatchObject({ status: 'signedIn', role: 'staff' })
  })
})

describe('the product version', () => {
  it('every save sends the version it has just read, and the version moves on', async () => {
    const { wrapper } = await signedIn()
    const kurta = bySku('KS-DAB-042')
    const sent: unknown[] = []
    server.use(
      http.put(`*/v1/vendor/products/${kurta.id}`, async ({ request }) => {
        sent.push(((await request.clone().json()) as { version?: number }).version)
      }),
    )
    const before = kurta.version
    const update = renderHook(() => useUpdateProduct(kurta.id), { wrapper })
    await act(async () => {
      await update.result.current.mutateAsync({ title: 'Indigo Dabu Co-ord Set' })
      await update.result.current.mutateAsync({ material: 'Cotton mul' })
    })
    expect(sent).toEqual([before, before + 1])
    expect(kurta.version).toBe(before + 2)
  })
})

describe('store details, commission, IFSC and size charts on vendor-api\'s real routes (PR #281)', () => {
  it('saving one section sends only that section: the masked payout is neither sent again nor wiped', async () => {
    const { wrapper } = await signedIn()
    const bodies: Record<string, unknown>[] = []
    server.use(
      http.put('*/v1/vendor/store-details/:section', async ({ request }) => {
        bodies.push((await request.clone().json()) as Record<string, unknown>)
      }),
    )
    const save = renderHook(() => useSaveStoreSection(), { wrapper })
    await act(async () => {
      await save.result.current.mutateAsync({ section: 'payout', body: { method: 'bank', holder_name: 'Kalki Studio LLP', account_number: '5010 0123 4567 4821', ifsc: 'hdfc0001234', current_password: DEMO_LOGIN.password } })
    })
    const kalkiStore = () => [...db().stores.values()][0]!
    expect(kalkiStore().payout).toEqual({ method: 'bank', holder_name: 'Kalki Studio LLP', account_number: '5010012345674821', ifsc: 'HDFC0001234' })
    let details: Awaited<ReturnType<typeof save.result.current.mutateAsync>> | undefined
    await act(async () => {
      details = await save.result.current.mutateAsync({ section: 'contact', body: { name: 'Kiran Shah', phone: '+91 98250 12345', email: 'Orders@KalkiStudio.in' } })
    })
    expect(Object.keys(bodies[1]!).sort()).toEqual(['email', 'name', 'phone'])
    expect(details).toMatchObject({
      contact: { name: 'Kiran Shah', phone: '9825012345', email: 'orders@kalkistudio.in' },
      payout: { method: 'bank', holder_name: 'Kalki Studio LLP', bank_name: 'HDFC Bank', account_last4: '4821', ifsc: 'HDFC0001234' },
      complete: true,
    })
    expect(JSON.stringify(details)).not.toContain('5010012345674821')
    expect(kalkiStore().payout).toMatchObject({ account_number: '5010012345674821' })
  })

  it('a payout to a bank vendor-api does not list is saved, without a bank name', async () => {
    const { wrapper } = await signedIn()
    const save = renderHook(() => useSaveStoreSection(), { wrapper })
    let details: Awaited<ReturnType<typeof save.result.current.mutateAsync>> | undefined
    await act(async () => {
      details = await save.result.current.mutateAsync({ section: 'payout', body: { method: 'bank', holder_name: 'Kalki Studio LLP', account_number: '123456789042', ifsc: 'ZZZZ0001234', current_password: DEMO_LOGIN.password } })
    })
    expect(details!.payout).toEqual({ method: 'bank', holder_name: 'Kalki Studio LLP', bank_name: null, account_last4: '9042', ifsc: 'ZZZZ0001234' })
    const lookup = renderHook(() => useIfsc('zzzz0001234'), { wrapper })
    await waitFor(() => expect(lookup.result.current.isError).toBe(true))
    expect(lookup.result.current.error).toMatchObject({ status: 404, code: 'ifsc_unknown' })
  })

  it('the IFSC lookup names the bank (no branch yet), and is not asked about a malformed code', async () => {
    const { wrapper } = setup()
    const known = renderHook(() => useIfsc(' hdfc 0001234 '), { wrapper })
    await waitFor(() => expect(known.result.current.isSuccess).toBe(true))
    expect(known.result.current.data).toEqual({ ifsc: 'HDFC0001234', bank: 'HDFC Bank', branch: null })
    const bad = renderHook(() => useIfsc('HDFC123'), { wrapper })
    expect(bad.result.current.fetchStatus).toBe('idle')
  })

  it('staff read the store details and the commission but cannot change the payout, the business details or the rate', async () => {
    const { wrapper } = await signedIn(DEMO_STAFF)
    const details = renderHook(() => useStoreDetails(), { wrapper })
    await waitFor(() => expect(details.result.current.isSuccess).toBe(true))
    const rate = renderHook(() => useCommission(), { wrapper })
    await waitFor(() => expect(rate.result.current.data).toMatchObject({ state: 'agreed', agreed_bps: 1200 }))
    const save = renderHook(() => useSaveStoreSection(), { wrapper })
    const propose = renderHook(() => useProposeCommission(), { wrapper })
    const refused: unknown[] = []
    await act(async () => {
      refused.push(await save.result.current.mutateAsync({ section: 'payout', body: { method: 'upi', upi_id: 'kalki@okhdfcbank', current_password: DEMO_STAFF.password } }).catch((e: unknown) => e))
      refused.push(await save.result.current.mutateAsync({ section: 'business', body: { legal_name: 'Kalki Studio LLP', gstin: null } }).catch((e: unknown) => e))
      refused.push(await propose.result.current.mutateAsync(1000).catch((e: unknown) => e))
    })
    for (const error of refused) expect(error).toMatchObject({ status: 403, code: 'forbidden' })
    await act(async () => {
      await save.result.current.mutateAsync({ section: 'returns', body: { window_days: 14, condition: 'any_reason', refund_days: 2 } })
    })
  })

  it('the commission is read from its own route and keeps when it last changed', async () => {
    const { wrapper } = await signedIn()
    const rate = renderHook(() => useCommission(), { wrapper })
    await waitFor(() => expect(rate.result.current.isSuccess).toBe(true))
    expect(rate.result.current.data!.updated_at).toMatch(/^\d{4}-/)
    const propose = renderHook(() => useProposeCommission(), { wrapper })
    await act(async () => {
      await propose.result.current.mutateAsync(1100)
    })
    await waitFor(() => expect(rate.result.current.data).toMatchObject({ state: 'proposed', agreed_bps: 1200, proposed_bps: 1100 }))
  })

  it('refreshing the seller reads the commission again: a rate Shazlo changed shows at once, not after the cache runs out', async () => {
    const { queryClient, wrapper } = await signedIn()
    const me = renderHook(() => useMe(), { wrapper })
    const rate = renderHook(() => useCommission(), { wrapper })
    await waitFor(() => expect(me.result.current.data?.vendor.commission).toMatchObject({ state: 'agreed', agreed_bps: 1200 }))
    await waitFor(() => expect(rate.result.current.data).toMatchObject({ state: 'agreed', agreed_bps: 1200 }))
    const kalki = db().vendors.find((v) => v.name === 'Kalki Studio')!.id
    decideCommission(db(), kalki, { set: 1500, note: 'New category rates from December' })
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: ['me'] })
    })
    await waitFor(() => expect(me.result.current.data?.vendor).toMatchObject({ commission_bps: 1500, commission: { state: 'agreed', agreed_bps: 1500 } }))
    await waitFor(() => expect(rate.result.current.data).toMatchObject({ state: 'agreed', agreed_bps: 1500 }))
  })

  it('a size chart photo is uploaded as a size_chart asset and saved by its id', async () => {
    const { wrapper } = await signedIn()
    const upload = renderHook(() => useUploadImage(), { wrapper })
    let photo: { key: string; url: string } | undefined
    await act(async () => {
      photo = await upload.result.current.mutateAsync({ file: new File(['chart'], 'chart.jpg', { type: 'image/jpeg' }), purpose: 'size_chart' })
    })
    expect(db().assets.get(photo!.key)).toMatchObject({ kind: 'size_chart', status: 'ready' })
    const save = renderHook(() => useSaveSizeChart('tops'), { wrapper })
    let chart: Awaited<ReturnType<typeof save.result.current.mutateAsync>> | undefined
    await act(async () => {
      chart = await save.result.current.mutateAsync({ measurements: { M: { chest: 102, shoulder: 45.5 } }, photo_url: photo!.url })
    })
    expect(chart).toMatchObject({ group: 'tops', photo_url: photo!.url, measurements: { M: { chest: 102, shoulder: 45.5, sleeve: null, length: null } } })
    expect([...db().sizeCharts.values()][0]!.tops).toMatchObject({ photo_asset_id: photo!.key })
  })
})

describe('signed out', () => {
  it('signs up with the store details, then verifies the email', async () => {
    const { wrapper } = setup()
    const signUp = renderHook(() => useSignUp(), { wrapper })
    await act(async () => {
      await signUp.result.current.mutateAsync({ ...validApplication, password: 'indigo-and-madder-26' })
    })
    const vendor = db().vendors.find((v) => v.name === 'Neel Threads')!
    expect(vendor.status).toBe('pending')
    expect(db().stores.get(vendor.id)).toMatchObject({ sells: 'both', city: 'Surat', payment: { cash: true, upi: true }, payout: { method: 'bank', ifsc: 'HDFC0001234' } })
    const token = db().emails.find((e) => e.kind === 'verify')!.token!
    const verify = renderHook(() => useVerifyEmail(), { wrapper })
    await act(async () => {
      await verify.result.current.mutateAsync({ token, password: 'indigo-and-madder-26' })
    })
    expect(db().users.find((u) => u.email === 'asha@neelthreads.in')?.verified).toBe(true)
  })

  it('a sign-up 422 comes back under the steps\' names', async () => {
    const { wrapper } = setup()
    const signUp = renderHook(() => useSignUp(), { wrapper })
    let error: unknown
    await act(async () => {
      error = await signUp.result.current
        .mutateAsync({ ...validApplication, password: 'indigo-and-madder-26', owner_name: '', returns: { window_days: 7, condition: null, refund_days: null } })
        .catch((e: unknown) => e)
    })
    expect(Object.keys((error as ApiError).fields).sort()).toEqual(['owner_name', 'returns.condition', 'returns.refund_days'])
  })
})
