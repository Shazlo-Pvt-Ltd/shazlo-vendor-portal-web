import { describe, expect, it } from 'vitest'
import { ApiError } from '../errors'
import type { ProductOut, ProductSummaryOut, RevisionOut } from '../wire'
import {
  addImage,
  changesNothing,
  contentFromInput,
  createBodyFromInput,
  liveStockChanges,
  moveImage,
  productFromApi,
  productInputField,
  removeImage,
  swapImages,
  submitErrors,
  summaryFromApi,
} from './products'

const T0 = '2026-11-01T10:00:00Z'
const T1 = '2026-11-02T10:00:00Z'
const T2 = '2026-11-03T10:00:00Z'

function revision(overrides: Partial<RevisionOut> = {}): RevisionOut {
  return {
    id: 'rev-1',
    version: 1,
    state: 'editing',
    title: 'Ajrakh Kurta',
    description: 'Block printed.',
    category: 'kurtas',
    subcategory: 'straight',
    gender: 'women',
    fabric: 'Cotton mul',
    weight_grams: 350,
    returnable: true,
    return_window_days: 7,
    main_colour: 'Indigo',
    other_colours: ['Red'],
    variants: [
      { id: 'v-m', sku: 'KS-1-M', size: 'M', color: '', price_paise: 249900, mrp_paise: 299900, is_active: true, stock: 4 },
      { id: 'v-s', sku: 'KS-1-S', size: 'S', color: '', price_paise: 249900, mrp_paise: 299900, is_active: true, stock: 2 },
    ],
    images: [
      { asset_id: 'a-back', url: 'https://res.cloudinary.com/x/back.jpg', position: 2, alt_text: null, angle: 'back' },
      { asset_id: 'a-front', url: 'https://res.cloudinary.com/x/front.jpg', position: 1, alt_text: 'Front', angle: 'front' },
      { asset_id: 'a-try', url: 'https://res.cloudinary.com/x/try.jpg', position: 3, alt_text: null, angle: 'tryon' },
    ],
    submitted_at: null,
    review: null,
    updated_at: T1,
    ...overrides,
  }
}

function product(overrides: Partial<ProductOut> = {}): ProductOut {
  return {
    id: 'p-1',
    sku: 'KS-1',
    status: 'draft',
    version: 1,
    created_at: T0,
    updated_at: T1,
    live: null,
    working: revision(),
    ...overrides,
  }
}

describe('productFromApi', () => {
  it('maps a draft: product type, gender, material, sizes, one price and photos in slot order', () => {
    const p = productFromApi(product())
    expect(p).toMatchObject({
      id: 'p-1',
      sku: 'KS-1',
      status: 'draft',
      title: 'Ajrakh Kurta',
      description: 'Block printed.',
      category: 'Kurtas',
      gender: 'Women',
      material: 'Cotton mul',
      main_colour: 'Indigo',
      other_colours: ['Red'],
      price_paise: 249900,
      mrp_paise: 299900,
      review: { state: 'none' },
      edit_in_review: false,
      updated_at: T1,
    })
    expect(p.variants).toEqual([
      { size: 'S', sku: 'KS-1-S', stock: 2 },
      { size: 'M', sku: 'KS-1-M', stock: 4 },
    ])
    expect(p.images.map((i) => [i.id, i.angle])).toEqual([
      ['a-front', 'front'],
      ['a-back', 'back'],
      ['a-try', 'tryon'],
    ])
    expect(p.history).toEqual([{ at: T0, event: 'created' }])
  })

  it('shows a change to a live product as "changes in review" while the live version stays', () => {
    const live = revision({ id: 'rev-1', state: 'live', title: 'Old title', submitted_at: T0, review: { status: 'approved', reason: null, reason_code: null, decided_at: T1 } })
    const working = revision({ id: 'rev-2', version: 2, state: 'in_review', title: 'New title', submitted_at: T2 })
    const p = productFromApi(product({ status: 'approved', live, working }))
    expect(p.status).toBe('approved')
    expect(p.edit_in_review).toBe(true)
    expect(p.title).toBe('New title')
    expect(p.review).toEqual({ state: 'waiting', at: T2 })
  })

  it('carries the reviewer\'s reason when the product was sent back', () => {
    const working = revision({ state: 'rejected', submitted_at: T1, review: { status: 'rejected', reason: 'Back photo is missing.', reason_code: 'photos', decided_at: T2 } })
    const p = productFromApi(product({ status: 'rejected', working }))
    expect(p.review).toEqual({ state: 'rejected', reason: 'Back photo is missing.', at: T2 })
    expect(p.history[0]).toEqual({ at: T2, event: 'rejected', note: 'Back photo is missing.' })
    expect(p.history.map((h) => h.event)).toEqual(['rejected', 'submitted', 'created'])
  })

  it('marks changes to a live product that were sent back', () => {
    const live = revision({ id: 'rev-1', state: 'live', submitted_at: T0, review: { status: 'approved', reason: null, reason_code: null, decided_at: T1 } })
    const working = revision({ id: 'rev-2', version: 2, state: 'rejected', submitted_at: T1, review: { status: 'rejected', reason: 'Back photo is missing.', reason_code: 'photos', decided_at: T2 } })
    expect(productFromApi(product({ status: 'approved', live, working }))).toMatchObject({ edit_sent_back: true, edit_in_review: false })
    // Never live: it is the product itself that needs changes.
    expect(productFromApi(product({ status: 'rejected', working })).edit_sent_back).toBe(false)
  })

  it('reads an approved product from its live revision', () => {
    const live = revision({ state: 'live', submitted_at: T1, review: { status: 'approved', reason: null, reason_code: null, decided_at: T2 } })
    const p = productFromApi(product({ status: 'approved', live, working: null }))
    expect(p.review).toEqual({ state: 'approved', at: T2 })
    expect(p.edit_in_review).toBe(false)
    expect(p.history.map((h) => h.event)).toEqual(['approved', 'submitted', 'created'])
  })

  it('adds an archived entry for an archived product', () => {
    const p = productFromApi(product({ status: 'archived', updated_at: T2 }))
    expect(p.history[0]).toEqual({ at: T2, event: 'archived' })
  })

  it('a draft with sizes but no price yet has no price', () => {
    const working = revision({ variants: [{ id: 'v', sku: 'KS-1-M', size: 'M', color: '', price_paise: null, mrp_paise: null, is_active: true, stock: 1 }] })
    expect(productFromApi(product({ working }))).toMatchObject({ price_paise: null, mrp_paise: null })
  })

  it('leaves out sizes that are switched off', () => {
    const working = revision({
      variants: [
        { id: 'v', sku: 'KS-1-M', size: 'M', color: '', price_paise: 100, mrp_paise: null, is_active: false, stock: 1 },
        { id: 'w', sku: 'KS-1-L', size: 'L', color: '', price_paise: 100, mrp_paise: null, is_active: true, stock: 3 },
      ],
    })
    expect(productFromApi(product({ working })).variants).toEqual([{ size: 'L', sku: 'KS-1-L', stock: 3 }])
  })

  it('copes with a malformed or partial answer instead of crashing a screen', () => {
    const broken = {
      id: 'p-9',
      sku: 'X',
      status: 'quarantined',
      created_at: T0,
      updated_at: T0,
      live: null,
      working: {
        title: null,
        category: 'spacesuits',
        gender: 'kids',
        other_colours: ['Red', 'Blue', 'Green'],
        variants: [{ sku: 'X-M', size: 'M', stock: null, price_paise: 'free' }],
        images: [{ asset_id: 'a', url: 'https://res.cloudinary.com/a.jpg', position: 1, angle: 'sideways' }, null],
      },
    } as unknown as ProductOut
    const p = productFromApi(broken)
    expect(p).toMatchObject({ status: 'draft', title: '', category: null, gender: null, material: '', description: '', price_paise: null })
    expect(p.other_colours).toEqual(['Red', 'Blue'])
    expect(p.variants).toEqual([{ size: 'M', sku: 'X-M', stock: 0 }])
    expect(p.images).toEqual([{ id: 'a', url: 'https://res.cloudinary.com/a.jpg', angle: 'extra' }])
  })

  it('makes an empty product of one with no revision at all', () => {
    const p = productFromApi(product({ working: null, live: null }))
    expect(p).toMatchObject({ title: '', images: [], variants: [], category: null, live: null, working: null })
  })

  it('keeps what is live beside the version being changed (the revision card)', () => {
    const live = revision({ id: 'rev-1', state: 'live', title: 'Old title', submitted_at: T0, review: { status: 'approved', reason: null, reason_code: null, decided_at: T1 } })
    const working = revision({
      id: 'rev-2',
      version: 2,
      state: 'editing',
      title: 'New title',
      variants: [{ id: 'v-m', sku: 'KS-1-M', size: 'M', color: '', price_paise: 199900, mrp_paise: 299900, is_active: true, stock: 9 }],
    })
    const p = productFromApi(product({ status: 'approved', live, working }))
    expect(p.title).toBe('New title')
    expect(p.price_paise).toBe(199900)
    expect(p.live).toMatchObject({ version: 1, title: 'Old title', price_paise: 249900, mrp_paise: 299900, category: 'Kurtas', gender: 'Women', material: 'Cotton mul', main_colour: 'Indigo' })
    expect(p.live?.variants).toEqual([
      { size: 'S', sku: 'KS-1-S', stock: 2 },
      { size: 'M', sku: 'KS-1-M', stock: 4 },
    ])
    expect(p.live?.images.map((i) => i.angle)).toEqual(['front', 'back', 'tryon'])
    expect(p.working).toEqual({ version: 2, state: 'editing', submitted_at: null })
  })

  it('says which version is being changed and whether it was ever sent (the delete rules need it)', () => {
    expect(productFromApi(product()).working).toEqual({ version: 1, state: 'editing', submitted_at: null })
    const rejected = revision({ state: 'rejected', submitted_at: T1, review: { status: 'rejected', reason: 'x', reason_code: null, decided_at: T2 } })
    expect(productFromApi(product({ status: 'rejected', working: rejected })).working).toEqual({ version: 1, state: 'rejected', submitted_at: T1 })
    expect(productFromApi(product({ working: revision({ state: 'mystery' }) })).working?.state).toBe('editing')
    expect(productFromApi(product({ working: revision({ version: 0 as never }) })).working?.version).toBe(1)
  })
})

describe('contentFromInput keeps the MRP', () => {
  it('when no size has a price yet and only the price is sent', () => {
    const working = revision({
      variants: [
        { id: 'v-m', sku: 'KS-1-M', size: 'M', color: '', price_paise: null, mrp_paise: 299900, is_active: true, stock: 4 },
      ],
    })
    const body = contentFromInput({ price_paise: 199900 }, product({ working }))
    expect(body.variants).toMatchObject([{ size: 'M', price_paise: 199900, mrp_paise: 299900 }])
  })
})

describe('contentFromInput', () => {
  const base = product()

  it('keeps what the portal does not edit, because a PUT replaces everything', () => {
    const body = contentFromInput({ title: 'Renamed' }, base)
    expect(body).toMatchObject({
      title: 'Renamed',
      subcategory: 'straight',
      weight_grams: 350,
      returnable: true,
      return_window_days: 7,
      category: 'kurtas',
      gender: 'women',
      fabric: 'Cotton mul',
    })
    expect(body.images).toEqual([
      { asset_id: 'a-front', alt_text: 'Front', angle: 'front' },
      { asset_id: 'a-back', alt_text: null, angle: 'back' },
      { asset_id: 'a-try', alt_text: null, angle: 'tryon' },
    ])
  })

  it('maps the screen\'s names to vendor-api\'s and turns blank text into null', () => {
    const body = contentFromInput({ category: 'T-shirts', gender: 'Unisex', material: '  ', description: '', main_colour: null, other_colours: [] }, base)
    expect(body).toMatchObject({ category: 't-shirts', gender: 'unisex', fabric: null, description: null, main_colour: null, other_colours: [] })
  })

  it('sets the one price on every size', () => {
    const body = contentFromInput({ price_paise: 199900, mrp_paise: null }, base)
    expect(body.variants?.map((v) => [v.sku, v.price_paise, v.mrp_paise])).toEqual([
      ['KS-1-M', 199900, null],
      ['KS-1-S', 199900, null],
    ])
  })

  it('keeps the codes of sizes that stay, leaves new ones to vendor-api and drops removed ones', () => {
    const body = contentFromInput({ variants: [{ size: 'M', sku: '', stock: 9 }, { size: 'One size', sku: '', stock: 1 }] }, base)
    expect(body.variants).toEqual([
      { sku: 'KS-1-M', size: 'M', color: '', is_active: true, price_paise: 249900, mrp_paise: 299900, stock: 9 },
      { size: 'One size', color: '', is_active: true, price_paise: 249900, mrp_paise: 299900, stock: 1 },
    ])
  })

  it('gives each saved variant to one row, even when a size has two', () => {
    const variants = [
      { id: 'v-red', sku: 'KS-1-RED', size: 'M', color: 'red', price_paise: 100, mrp_paise: null, is_active: true, stock: 1 },
      { id: 'v-blue', sku: 'KS-1-BLUE', size: 'M', color: 'blue', price_paise: 100, mrp_paise: null, is_active: true, stock: 2 },
    ]
    const body = contentFromInput({ variants: [{ size: 'M', sku: 'KS-1-M', stock: 3 }, { size: 'M', sku: 'KS-1-M', stock: 4 }] }, product({ working: revision({ variants }) }))
    expect(body.variants?.map((v) => [v.sku, v.color, v.stock])).toEqual([['KS-1-RED', 'red', 3], ['KS-1-BLUE', 'blue', 4]])
  })

  it('never sends a negative or fractional stock', () => {
    const body = contentFromInput({ variants: [{ size: 'M', sku: 'KS-1-M', stock: -3 }, { size: 'L', sku: '', stock: 2.7 }] }, base)
    expect(body.variants?.map((v) => v.stock)).toEqual([0, 2])
  })

  it('starts a new product from nothing, with no codes', () => {
    const body = createBodyFromInput({ title: 'Kala Overshirt', variants: [{ size: 'L', sku: '', stock: 1 }], price_paise: 120000 })
    expect(body).toEqual({
      title: 'Kala Overshirt',
      category: null,
      gender: null,
      description: null,
      fabric: null,
      main_colour: null,
      other_colours: [],
      variants: [{ size: 'L', color: '', is_active: true, price_paise: 120000, mrp_paise: null, stock: 1 }],
      images: [],
      returnable: false,
    })
  })
})

describe('photo slots', () => {
  const content = contentFromInput({}, product())

  it('a named slot holds one photo: adding replaces it', () => {
    const next = addImage(content, { assetId: 'a-new', angle: 'front' })
    expect(next.images?.filter((i) => i.angle === 'front')).toEqual([{ asset_id: 'a-new', alt_text: null, angle: 'front' }])
    expect(next.images).toHaveLength(3)
  })

  it('extra and try-on photos add up', () => {
    const next = addImage(content, { assetId: 'a-try-2', angle: 'tryon' })
    expect(next.images?.filter((i) => i.angle === 'tryon').map((i) => i.asset_id)).toEqual(['a-try', 'a-try-2'])
  })

  it('moving to a taken named slot swaps the two photos', () => {
    const next = moveImage(content, 'a-back', 'front')
    expect(next.images?.find((i) => i.asset_id === 'a-back')?.angle).toBe('front')
    expect(next.images?.find((i) => i.asset_id === 'a-front')?.angle).toBe('back')
  })

  it('moving to an empty slot just moves it', () => {
    const next = moveImage(content, 'a-try', 'detail')
    expect(next.images?.find((i) => i.asset_id === 'a-try')?.angle).toBe('detail')
  })

  it('swaps the places of two extra photos', () => {
    const two = addImage(addImage(content, { assetId: 'a-x1', angle: 'extra' }), { assetId: 'a-x2', angle: 'extra' })
    const next = swapImages(two, 'a-x2', 'a-x1', 'before')
    expect(next.images?.map((i) => i.asset_id)).toEqual(['a-front', 'a-back', 'a-try', 'a-x2', 'a-x1'])
    expect(swapImages(two, 'a-x1', 'a-x2', 'after')).toEqual(next)
    expect(swapImages(two, 'a-x1', 'gone', 'after')).toEqual(two)
    expect(swapImages(two, 'gone', 'a-x1', 'before')).toEqual(two)
  })

  it('does not undo a swap that is asked for twice', () => {
    const two = addImage(addImage(content, { assetId: 'a-x1', angle: 'extra' }), { assetId: 'a-x2', angle: 'extra' })
    const once = swapImages(two, 'a-x1', 'a-x2', 'after')
    expect(swapImages(once, 'a-x1', 'a-x2', 'after')).toEqual(once)
  })

  it('a photo that gives up its slot takes the place of the one that moved in', () => {
    const two = addImage(addImage(content, { assetId: 'a-x1', angle: 'extra' }), { assetId: 'a-x2', angle: 'extra' })
    const next = moveImage(two, 'a-x2', 'front')
    expect(next.images?.map((i) => [i.asset_id, i.angle])).toEqual([['a-x2', 'front'], ['a-back', 'back'], ['a-try', 'tryon'], ['a-x1', 'extra'], ['a-front', 'extra']])
  })

  it('removes one photo', () => {
    expect(removeImage(content, 'a-back').images?.map((i) => i.asset_id)).toEqual(['a-front', 'a-try'])
  })
})

describe('field names in a 422', () => {
  it('names vendor-api\'s fields the way the editor does', () => {
    expect(productInputField('fabric')).toBe('material')
    expect(productInputField('variants.0.price_paise')).toBe('price_paise')
    expect(productInputField('variants.3.mrp_paise')).toBe('mrp_paise')
    expect(productInputField('variants.1.stock')).toBe('variants')
    expect(productInputField('images.2.asset_id')).toBe('photos')
    expect(productInputField('other_colours.1')).toBe('other_colours')
    expect(productInputField('category')).toBe('category')
    expect(productInputField('weight_grams')).toBeNull()
  })

  it('maps a refused submit to the editor\'s requirement keys', () => {
    const refused = new ApiError({
      status: 422,
      code: 'product_incomplete',
      message: 'Finish the product first.',
      fieldErrors: { fabric: 'Add the material', tryon_photos: 'Add 3 more try-on photos', photos: 'Add the back photo', store_details: 'Finish your store details first' },
    })
    const mapped = submitErrors(refused) as ApiError
    expect(mapped.fieldErrors).toEqual({
      material: 'Add the material',
      tryon: 'Add 3 more try-on photos',
      photos: 'Add the back photo',
      store_details: 'Finish your store details first',
    })
  })

  it('leaves other errors alone', () => {
    const conflict = new ApiError({ status: 409, code: 'product_in_review', message: 'In review' })
    expect((submitErrors(conflict) as ApiError).status).toBe(409)
  })
})

describe('list rows', () => {
  const row: ProductSummaryOut = {
    id: 'p-1',
    sku: 'KS-1',
    status: 'approved',
    version: 4,
    title: 'Ajrakh Kurta',
    category: 'kurtas',
    has_pending_changes: true,
    updated_at: T1,
    price_paise: 249900,
    mrp_paise: 299900,
    stock: 6,
    thumbnail_url: 'https://res.cloudinary.com/x/front.jpg',
    main_colour: 'Indigo',
    gender: 'women',
    working_state: 'in_review',
  }

  it('reads a row as the list shows it', () => {
    expect(summaryFromApi(row)).toEqual({
      id: 'p-1',
      title: 'Ajrakh Kurta',
      sku: 'KS-1',
      category: 'Kurtas',
      main_colour: 'Indigo',
      status: 'approved',
      price_paise: 249900,
      mrp_paise: 299900,
      stock: 6,
      thumbnail_url: 'https://res.cloudinary.com/x/front.jpg',
      updated_at: T1,
      edit_in_review: true,
      edit_sent_back: false,
      publishing: false,
    })
  })

  it('a change that is still being edited is not "in review"', () => {
    expect(summaryFromApi({ ...row, working_state: 'editing' }).edit_in_review).toBe(false)
    expect(summaryFromApi({ ...row, status: 'draft' }).edit_in_review).toBe(false)
  })

  it('marks a live product whose changes were sent back, and only a live one', () => {
    expect(summaryFromApi({ ...row, working_state: 'rejected' })).toMatchObject({ status: 'approved', edit_sent_back: true, edit_in_review: false })
    expect(summaryFromApi({ ...row, status: 'rejected', working_state: 'rejected' }).edit_sent_back).toBe(false)
    for (const working_state of ['editing', 'in_review', 'withdrawn', null] as const) {
      expect(summaryFromApi({ ...row, working_state }).edit_sent_back).toBe(false)
    }
  })

  it('reads odd values safely', () => {
    expect(summaryFromApi({ ...row, status: 'quarantined', category: 'spacesuits', stock: -3, price_paise: 'free' as never, thumbnail_url: 7 as never })).toMatchObject({
      status: 'draft',
      category: null,
      stock: 0,
      price_paise: null,
      thumbnail_url: null,
    })
    expect(summaryFromApi({ ...row, stock: null }).stock).toBeNull()
  })
})

describe('stock of a live product (#437)', () => {
  const sizes = (stock: number) => [
    { id: 'v-m', sku: 'A-M', size: 'M', color: '', price_paise: 100, mrp_paise: 200, is_active: true, stock },
  ]
  const live = { id: 'p', sku: 'A', status: 'approved', version: 3, created_at: T0, updated_at: T1, live: revision({ state: 'live', variants: sizes(4) }), working: null } satisfies ProductOut

  it('is what the screen changed on a size on sale, and nothing to PUT once saved', () => {
    const input = { variants: [{ size: 'M', sku: 'A-M', stock: 9 }], price_paise: 100, mrp_paise: 200 }
    expect(liveStockChanges(input, live)).toEqual([{ variant_id: 'v-m', stock: 9 }])
    const saved = { ...live, live: revision({ state: 'live', variants: sizes(9) }) }
    expect(liveStockChanges(input, saved)).toEqual([])
    expect(changesNothing(input, saved)).toBe(true)
    expect(changesNothing({ ...input, title: 'New title' }, saved)).toBe(false)
  })

  it('leaves a product that is not live to the usual save', () => {
    const draft = { ...live, status: 'draft', live: null, working: revision({ variants: sizes(4) }) } satisfies ProductOut
    expect(liveStockChanges({ variants: [{ size: 'M', sku: 'A-M', stock: 9 }] }, draft)).toEqual([])
  })
})
