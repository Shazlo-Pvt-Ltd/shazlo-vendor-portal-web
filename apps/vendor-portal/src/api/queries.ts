import { keepPreviousData, useIsMutating, useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query'
import { defaultDeps, uploadImage } from './uploads/upload'
import type { StoreSection } from '../lib/storeDetails'
import { isValidIfsc, normaliseIfsc } from '../lib/validators'
import { assetIdForUrl, rememberAsset } from './adapters/assets'
import { brandErrors, brandPageFromApi, draftBodyFromProfile, draftReadyForReview, publishedAsBody } from './adapters/brand'
import { genderToApi, productTypeFromApi, productTypeToApi } from './adapters/common'
import { importCommitFromReport, importJobFromReport, importReportFromApi, WHOLE_ROW } from './adapters/imports'
import { commissionFromApi, commissionRulesFromApi, meFromApi } from './adapters/me'
import {
  addImage,
  contentFromInput,
  createBodyFromInput,
  moveImage,
  productFromApi,
  removeImage,
  swapImages,
  submitErrors,
  summaryFromApi,
} from './adapters/products'
import { reviewItemFromSubmission, reviewStateOf, submissionFromApi } from './adapters/reviews'
import { signupBodyFromApplication, signupErrors } from './adapters/signup'
import { sizeChartBody, sizeChartFromApi } from './adapters/sizeCharts'
import { ifscFromApi, storeDetailsFromApi, storeErrors } from './adapters/storeDetails'
import { teamUserFromApi } from './adapters/team'
import { downloadImportTemplate, importProducts } from './endpoints'
import { ApiError, NetworkError } from './errors'
import { getApiClient } from './instance'
import type { SessionHold } from './session'
import { untilAllowed } from './untilAllowed'
import { useWrite } from './useWrite'
import type {
  ApplicationReceipt,
  BrandPage,
  BulkResult,
  Commission,
  CommissionRules,
  Gender,
  IfscBank,
  ImportCommit,
  ImportJob,
  ImportMode,
  ImportReport,
  Me,
  NewOrders,
  OrderAction,
  OrderDetail,
  OrderHistoryEntry,
  OrderPage,
  OrderState,
  OrderStatus,
  PhotoAngle,
  Product,
  ProductPage,
  ProductStatus,
  ProductSummary,
  ReviewFilter,
  ReviewPage,
  Schemas,
  SizeChart,
  SizeChartGroup,
  SizeChartInput,
  StatusCounts,
  StoreDetails,
  SubmissionPage,
  SubmissionStatus,
  Summary,
  TeamUser,
  UploadedImage,
  UploadPurpose,
  VendorApplication,
} from './model'
import type { AssetKind, DraftOut, ImportReportOut, ProductOut, SessionIn, SizeChartOut, SubmissionOut } from './wire'

// Every screen reads and writes through these hooks, so cache keys, invalidation and the
// translation between vendor-api and the view models (src/api/adapters) live in one place. Each
// hook keeps Build 2's name and return shape; underneath it calls vendor-api's routes
// through main's client.

export type ProductFilters = {
  status?: Schemas['ProductStatus']
  q?: string
  category?: string
  gender?: string
  stock?: 'in_stock' | 'low' | 'out'
  sort?: 'updated_desc' | 'price_asc' | 'price_desc' | 'stock_asc'
  cursor?: string
  limit?: number
}

export const keys = {
  me: ['me'] as const,
  summary: ['summary'] as const,
  brand: ['brand-page'] as const,
  counts: ['product-counts'] as const,
  products: (filters: ProductFilters = {}) => ['products', filters] as const,
  allProducts: ['products'] as const,
  product: (id: string) => ['product', id] as const,
  productRaw: (id: string) => ['product-raw', id] as const,
  reviews: (filter: ReviewFilter | undefined, limit: number) => ['reviews', filter ?? 'all', limit] as const,
  allReviews: ['reviews'] as const,
  submissions: (params: SubmissionParams = {}) => ['submissions', params] as const,
  allSubmissions: ['submissions'] as const,
  importJob: (id: string) => ['import', id] as const,
  storeDetails: ['store-details'] as const,
  commission: ['commission'] as const,
  commissionRules: ['commission-rules'] as const,
  ifsc: (code: string) => ['ifsc', code] as const,
  sizeChart: (group: Schemas['SizeChartGroup']) => ['size-chart', group] as const,
  sizeChartRaw: (group: Schemas['SizeChartGroup']) => ['size-chart-raw', group] as const,
  team: ['team'] as const,
  orders: (status: OrderStatus | undefined, page: number) => ['orders', status ?? 'all', page] as const,
  newOrders: ['orders', 'new-count'] as const,
  allOrders: ['orders'] as const,
  order: (id: string) => ['order', id] as const,
  orderHistory: (id: string) => ['order-history', id] as const,
  orderAnswer: (id: string) => ['order-answer', id] as const,
  allOrderAnswers: ['order-answer'] as const,
}

/** How long a read made for another read (counts, a product's details, the store details) is reused. */
const SHARED_MS = 15_000
const PAGE = 100
/** Products read in full at once when the list must be filtered or sorted in the portal. */
const DETAIL_BATCH = 6

// ---- calling vendor-api --------------------------------------------------------------------------

const client = () => getApiClient()

const isAbort = (error: unknown) => error instanceof DOMException && error.name === 'AbortError'

const unreadable = () => new ApiError({ status: 502, code: 'bad_response', message: 'The server sent an answer the portal could not read. Try again.' })

/**
 * The data of a call. A body that is not JSON (a proxy's error page, a cut-off answer) becomes an
 * {@link ApiError} `bad_response` instead of a parser's error, so screens show their usual failure.
 */
async function call<T>(request: Promise<{ data?: T }>): Promise<T> {
  try {
    const { data } = await request
    return data as T
  } catch (error) {
    if (error instanceof ApiError || error instanceof NetworkError || isAbort(error)) throw error
    throw unreadable()
  }
}

/** Like {@link call}, for answers that must be a JSON object. */
async function callObject<T>(request: Promise<{ data?: T }>): Promise<T> {
  const data = await call(request)
  if (typeof data !== 'object' || data === null || Array.isArray(data)) throw unreadable()
  return data
}

const notFound = (error: unknown) => error instanceof ApiError && error.status === 404

// ---- shared reads --------------------------------------------------------------------------------

async function total(status: ProductStatus | null): Promise<number> {
  const page = await callObject(client().GET('/v1/vendor/products', { params: { query: { ...(status ? { status } : {}), limit: 1 } } }))
  return Number.isInteger(page.total) ? page.total : 0
}

// Several hooks wait for one shared read, so none of them passes its own `signal` on: a reader that
// goes away would cancel it for the others, who would then wait for a retry.

/** Product counts by status, from `?status=…&limit=1` totals (archived ones are never in `all`). */
function productCounts(qc: QueryClient): Promise<StatusCounts> {
  return qc.fetchQuery({
    queryKey: keys.counts,
    staleTime: SHARED_MS,
    queryFn: async () => {
      const [all, approved, pending_review, rejected, draft, archived] = await Promise.all([
        total(null),
        total('approved'),
        total('pending_review'),
        total('rejected'),
        total('draft'),
        total('archived'),
      ])
      return { all, approved, pending_review, rejected, draft, archived }
    },
  })
}

/** Keeps a product just read or saved. A write passes its `hold`: the answer is not kept for the next seller. */
function remember(qc: QueryClient, raw: ProductOut, hold?: SessionHold): Product {
  const product = productFromApi(raw)
  if (hold && !hold.isSame()) return product
  qc.setQueryData(keys.productRaw(product.id), raw)
  qc.setQueryData(keys.product(product.id), product)
  return product
}

async function fetchProductRaw(id: string, signal?: AbortSignal): Promise<ProductOut> {
  return callObject(client().GET('/v1/vendor/products/{product_id}', { params: { path: { product_id: id } }, signal }))
}

/** One product in full, reused for a short while by the list, the review page and the editor. */
async function productDetail(qc: QueryClient, id: string, signal?: AbortSignal): Promise<Product> {
  const raw = await qc.fetchQuery({ queryKey: keys.productRaw(id), staleTime: SHARED_MS, queryFn: () => fetchProductRaw(id, signal) })
  return remember(qc, raw)
}

async function inBatches<T, R>(items: readonly T[], size: number, task: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = []
  for (let i = 0; i < items.length; i += size) out.push(...(await Promise.all(items.slice(i, i + size).map(task))))
  return out
}

/**
 * `GET /v1/vendor/commission`: the whole team reads it. Read again every time the seller is read,
 * because Shazlo changes it on its side and it used to come with the session (Build 2 refreshed
 * `['me']` to see it). A read already under way is shared, and the result also feeds `useCommission`.
 */
function commission(qc: QueryClient): Promise<Commission> {
  return qc.fetchQuery({
    queryKey: keys.commission,
    staleTime: 0,
    queryFn: async () => commissionFromApi(await callObject(client().GET('/v1/vendor/commission'))),
  })
}

function storeDetails(qc: QueryClient): Promise<StoreDetails> {
  return qc.fetchQuery({
    queryKey: keys.storeDetails,
    staleTime: SHARED_MS,
    queryFn: async () => storeDetailsFromApi(await callObject(client().GET('/v1/vendor/store-details'))),
  })
}

async function publishedBrand(signal?: AbortSignal) {
  try {
    const published = await callObject(client().GET('/v1/vendor/brand-profile/published', { signal }))
    rememberAsset(published.logo_url, published.logo_asset_id)
    rememberAsset(published.banner_url, published.banner_asset_id)
    return published
  } catch (error) {
    if (notFound(error)) return null
    throw error
  }
}

async function latestBrandSubmission(signal?: AbortSignal): Promise<SubmissionOut | null> {
  const page = await callObject(client().GET('/v1/vendor/submissions', { params: { query: { subject: 'brand_profile', limit: 1 } }, signal }))
  return Array.isArray(page.items) ? (page.items[0] ?? null) : null
}

async function brandDraft(signal?: AbortSignal): Promise<DraftOut> {
  const draft = await callObject(client().GET('/v1/vendor/brand-profile', { signal }))
  rememberAsset(draft.logo_url, draft.logo_asset_id)
  rememberAsset(draft.banner_url, draft.banner_asset_id)
  return draft
}

async function brandPage(draft?: DraftOut, signal?: AbortSignal): Promise<BrandPage> {
  const [current, published, latest] = await Promise.all([draft ?? brandDraft(signal), publishedBrand(signal), latestBrandSubmission(signal)])
  return brandPageFromApi({ draft: current, published, latest })
}

// ---- reads ---------------------------------------------------------------------------------------

export function useMe(enabled = true) {
  const qc = useQueryClient()
  return useQuery<Me>({
    queryKey: keys.me,
    enabled,
    queryFn: async ({ signal }) => {
      const [me, rate, store, published, counts] = await Promise.all([
        callObject(client().GET('/v1/vendor/me', { signal })),
        // Without the commission there is no rate to show, never a default one.
        commission(qc).catch((error: unknown) => {
          if (isAbort(error)) throw error
          return null
        }),
        // Without the store details, "Store details" stays a to-do on Home.
        storeDetails(qc).catch((error: unknown) => {
          if (isAbort(error)) throw error
          return null
        }),
        publishedBrand(signal).catch((error: unknown) => {
          if (isAbort(error)) throw error
          return null
        }),
        productCounts(qc),
      ])
      return meFromApi({ me, commission: rate, store, brandLive: published !== null, counts })
    },
  })
}

export function useSummary() {
  const qc = useQueryClient()
  return useQuery<Summary>({
    queryKey: keys.summary,
    queryFn: async ({ signal }) => {
      const [products, pending] = await Promise.all([
        productCounts(qc),
        callObject(client().GET('/v1/vendor/submissions', { params: { query: { status: 'pending', limit: 1 } }, signal })),
      ])
      const waiting = Number.isInteger(pending.total) ? pending.total : 0
      let oldest: number | null = null
      if (waiting > 0) {
        // Newest first: the oldest waiting review is the last one.
        const last = await callObject(client().GET('/v1/vendor/submissions', { params: { query: { status: 'pending', limit: 1, offset: waiting - 1 } }, signal }))
        const at = Date.parse(String(last.items?.[0]?.submitted_at ?? ''))
        if (!Number.isNaN(at)) oldest = Math.max(0, Math.floor((Date.now() - at) / 3_600_000))
      }
      return { products, reviews_waiting: waiting, oldest_waiting_hours: oldest, sent_back: products.rejected }
    },
  })
}

export function useBrandPage() {
  return useQuery<BrandPage>({ queryKey: keys.brand, queryFn: ({ signal }) => brandPage(undefined, signal) })
}

function categoryQuery(category: string | undefined): string | undefined {
  if (!category) return undefined
  return productTypeToApi(productTypeFromApi(category)) ?? category.toLowerCase()
}

function stockOf(p: ProductSummary): number {
  return p.stock ?? 0
}

/** Build 2's stock filters that vendor-api's `in_stock` cannot say alone: they are worked out here from each row's stock. */
function stockThreshold(stock: ProductFilters['stock'], s: ProductSummary): boolean {
  if (stock === 'low') return stockOf(s) > 0 && stockOf(s) <= 5
  if (stock === 'in_stock') return stockOf(s) > 5
  return true
}

/**
 * A page of products with Build 2's columns: each row carries its price, stock, photo and colour,
 * and vendor-api filters by gender and stock and sorts, so a page is one request. Build 2's "low"
 * and "in stock" thresholds are worked out here from the rows (pages of 100, no product read in
 * full).
 */
async function productPage(qc: QueryClient, filters: ProductFilters, signal?: AbortSignal): Promise<ProductPage> {
  const limit = filters.limit ?? 25
  const offset = Math.max(0, Number(filters.cursor ?? 0) || 0)
  const query = {
    ...(filters.status ? { status: filters.status } : {}),
    ...(filters.q ? { q: filters.q } : {}),
    ...(filters.category ? { category: categoryQuery(filters.category) } : {}),
  }
  const counts = await productCounts(qc)
  const gender = filters.gender ? genderToApi(filters.gender as Gender) : null
  // A gender the portal does not know matches nothing.
  if (filters.gender && !gender) return { items: [], total: 0, next_cursor: null, counts }
  const extra = {
    ...(gender ? { gender } : {}),
    ...(filters.stock === 'out' ? { in_stock: false } : filters.stock ? { in_stock: true } : {}),
    ...(filters.sort && filters.sort !== 'updated_desc' ? { sort: filters.sort } : {}),
  }
  const byThreshold = filters.stock === 'low' || filters.stock === 'in_stock'
  const page = (from: number, size: number) => callObject(client().GET('/v1/vendor/products', { params: { query: { ...query, ...extra, limit: size, offset: from } }, signal }))
  const rowsOf = (p: Awaited<ReturnType<typeof page>>) => (Array.isArray(p.items) ? p.items : [])
  const first = await page(byThreshold ? 0 : offset, byThreshold ? PAGE : limit)
  const firstRows = rowsOf(first)
  const firstTotal = Number.isInteger(first.total) ? first.total : firstRows.length

  if (!byThreshold) {
    return { items: firstRows.map(summaryFromApi), total: firstTotal, next_cursor: offset + limit < firstTotal ? String(offset + limit) : null, counts }
  }
  const rows = [...firstRows]
  for (let from = PAGE; from < firstTotal; from += PAGE) {
    const more = rowsOf(await page(from, PAGE))
    if (more.length === 0) break
    rows.push(...more)
  }
  const matching = rows.map(summaryFromApi).filter((s) => stockThreshold(filters.stock, s))
  return { items: matching.slice(offset, offset + limit), total: matching.length, next_cursor: offset + limit < matching.length ? String(offset + limit) : null, counts }
}

export function useProducts(filters: ProductFilters) {
  const qc = useQueryClient()
  return useQuery<ProductPage>({
    queryKey: keys.products(filters),
    queryFn: ({ signal }) => productPage(qc, filters, signal),
    placeholderData: keepPreviousData,
  })
}

export function useProduct(id: string | undefined) {
  const qc = useQueryClient()
  return useQuery<Product>({
    queryKey: keys.product(id ?? ''),
    queryFn: async ({ signal }) => remember(qc, await fetchProductRaw(id!, signal)),
    enabled: Boolean(id),
  })
}

// vendor-api lists everything sent for review, newest first, a page at a time. The list is read from
// the top until it holds `limit` items of the kind asked for: a big import can put hundreds of waiting
// items in front of the last decision.
const REVIEW_PAGE = 100
const isReviewed = (state: ReviewPage['items'][number]['state'], filter: ReviewFilter | undefined) => filter === undefined || state === filter || (filter === 'decided' && state !== 'waiting')

async function reviewPage(qc: QueryClient, filter: ReviewFilter | undefined, limit: number, signal?: AbortSignal): Promise<ReviewPage> {
  const count = async (status: 'pending' | 'rejected' | 'approved') =>
    (await callObject(client().GET('/v1/vendor/submissions', { params: { query: { status, limit: 1 } }, signal }))).total ?? 0
  const wanted = (s: SubmissionOut) => {
    const state = reviewStateOf(s)
    return state !== null && isReviewed(state, filter)
  }
  const list = async () => {
    const seen = new Map<string, SubmissionOut>()
    const size = filter === undefined ? Math.min(limit, REVIEW_PAGE) : REVIEW_PAGE
    for (let offset = 0; ; offset += size) {
      const page = await callObject(client().GET('/v1/vendor/submissions', { params: { query: { status: 'all', limit: size, offset } }, signal }))
      const rows: SubmissionOut[] = Array.isArray(page.items) ? page.items : []
      // One sent between two reads moves the rest down a place, so a row can come twice.
      for (const row of rows) seen.set(String(row.id), row)
      const all = [...seen.values()]
      const found = all.filter(wanted)
      if (found.length >= limit || rows.length < size) return { all, submissions: found.slice(0, limit) }
    }
  }
  const [{ all, submissions }, waiting, rejected, approved] = await Promise.all([list(), count('pending'), count('rejected'), count('approved')])
  const counts = { all: waiting + rejected + approved, waiting, rejected, approved }
  const there = filter === undefined ? counts.all : filter === 'decided' ? rejected + approved : counts[filter]
  const ids = [...new Set(submissions.flatMap((s) => (s.subject === 'product' && s.product_id ? [s.product_id] : [])))]
  const products = new Map<string, { thumbnail: string | null }>()
  await inBatches(ids, DETAIL_BATCH, async (id) => {
    const product = await productDetail(qc, id, signal).catch((error: unknown) => {
      if (isAbort(error)) throw error
      return null
    })
    const front = product?.images.find((i) => i.angle === 'front') ?? product?.images[0]
    products.set(id, { thumbnail: front?.url ?? null })
  })
  const brand = submissions.some((s) => s.subject === 'brand_profile') ? await publishedBrand(signal).catch(() => null) : null
  const toItems = (rows: SubmissionOut[]) => rows.flatMap((s) => reviewItemFromSubmission(s, { products, brandThumbnail: brand?.banner_url ?? null }) ?? [])
  return { items: toItems(submissions), newest: toItems(all), older: submissions.length >= limit && there > limit, counts }
}

/** The newest `limit` review items of one kind (all of them without a filter), with the counts of each state. */
export function useReviews(filter?: ReviewFilter, limit = 50, enabled = true) {
  const qc = useQueryClient()
  return useQuery<ReviewPage>({
    queryKey: keys.reviews(filter, limit),
    queryFn: ({ signal }) => reviewPage(qc, filter, limit, signal),
    enabled,
    // While more is read the list stays on screen. Another tab shows its part of everything sent when
    // that was read to the end; else only the counts are its own.
    placeholderData: (before, query) => {
      if (before && query?.queryKey[1] === (filter ?? 'all')) return before
      const all = qc.getQueriesData<ReviewPage>({ queryKey: [...keys.allReviews, 'all'] }).find(([, page]) => page && !page.older)?.[1]
      if (all) return { ...all, items: all.items.filter((item) => isReviewed(item.state, filter)) }
      return before && { ...before, items: [], older: false, reading: true }
    },
  })
}

// Bulk import jobs live in this tab's memory: the file is kept so the import can run it again for real.
const importJobs = new Map<string, { file: File; job: ImportJob }>()
let importSeq = 0

export function useImportJob(id: string | null) {
  return useQuery<ImportJob>({
    queryKey: keys.importJob(id ?? ''),
    queryFn: () => {
      const found = id ? importJobs.get(id) : undefined
      if (!found) throw new ApiError({ status: 404, code: 'import_not_found', message: 'That import has ended. Upload the file again.' })
      return found.job
    },
    enabled: Boolean(id),
    refetchInterval: (query) => (query.state.data?.status === 'checking' ? 1000 : false),
  })
}

export function useStoreDetails(enabled = true) {
  return useQuery<StoreDetails>({
    queryKey: keys.storeDetails,
    queryFn: async ({ signal }) => storeDetailsFromApi(await callObject(client().GET('/v1/vendor/store-details', { signal }))),
    enabled,
  })
}

// The bank for an IFSC, looked up once the code has the right shape ("hdfc0001234" works).
// vendor-api answers 404 `ifsc_unknown` for a well-formed code of a bank it does not list, which a
// payout may still use, and 422 `ifsc_format` for anything else. Neither is retried.
export function useIfsc(code: string | null | undefined) {
  const ifsc = normaliseIfsc(code ?? '')
  return useQuery<IfscBank>({
    queryKey: keys.ifsc(ifsc),
    queryFn: async ({ signal }) => ifscFromApi(await callObject(client().GET('/v1/public/ifsc/{code}', { params: { path: { code: ifsc } }, signal }))),
    enabled: isValidIfsc(ifsc),
    staleTime: Infinity,
    retry: false,
  })
}

async function sizeChartRaw(qc: QueryClient, group: SizeChartGroup, hold?: SessionHold, signal?: AbortSignal): Promise<SizeChartOut> {
  const raw = await callObject(client().GET('/v1/vendor/size-charts/{group}', { params: { path: { group } }, signal }))
  rememberAsset(raw.photo_url, raw.photo_asset_id)
  if (!hold || hold.isSame()) qc.setQueryData(keys.sizeChartRaw(group), raw)
  return raw
}

// The brand's size chart for a product type's group (sizeChartGroupFor in src/lib/catalog.ts);
// an empty chart when none is saved. Disabled for types without a chart (null).
export function useSizeChart(group: Schemas['SizeChartGroup'] | null | undefined) {
  const qc = useQueryClient()
  return useQuery<SizeChart>({
    queryKey: group ? keys.sizeChart(group) : ['size-chart', 'none'],
    queryFn: async ({ signal }) => sizeChartFromApi(await sizeChartRaw(qc, group!, undefined, signal), group!),
    enabled: Boolean(group),
  })
}

// ---- sign-up and passwords (signed out) ----------------------------------------------------------

async function signUp(application: VendorApplication): Promise<ApplicationReceipt> {
  try {
    await call(client().POST('/v1/auth/signup', { body: signupBodyFromApplication(application) }))
  } catch (error) {
    throw signupErrors(error)
  }
  return { id: '', status: 'applied' }
}

/**
 * Calls that carry a password (or a bank account number) are dropped from the mutation cache as
 * soon as nothing watches them (`gcTime: 0`): with the screen's `reset()`, no copy outlives the call.
 * Offline they fail at once (`networkMode: 'always'`): by default the call would wait with the
 * password, showing no error, and send itself when the connection is back.
 */
const FORGET_AT_ONCE = { gcTime: 0, networkMode: 'always' } as const

/** Sign-up with the store details (`POST /v1/auth/signup`). A 422's fields are named as the steps name them. */
export function useSignUp() {
  return useMutation({ mutationFn: signUp, ...FORGET_AT_ONCE })
}

/** `POST /v1/auth/verify-email` with the token from the emailed link and the sign-up password. 400 `invalid_token` when either is wrong. */
export function useVerifyEmail() {
  return useMutation({ mutationFn: async (body: { token: string; password: string }) => void (await call(client().POST('/v1/auth/verify-email', { body }))) })
}

/** Asks for a new verification email. Always accepted, so it never says whether the address exists. */
export function useResendVerification() {
  return useMutation({ mutationFn: async (email: string) => void (await call(client().POST('/v1/auth/resend-verification', { body: { email: email.trim() } }))) })
}

/** Asks for a password reset link. Always accepted. */
export function useForgotPassword() {
  return useMutation({ mutationFn: async (email: string) => void (await call(client().POST('/v1/auth/forgot-password', { body: { email: email.trim() } }))) })
}

/**
 * Sets a password from an emailed link (reset or invite: `/set-password`, `/reset-password`,
 * `/accept-invite`). It does not sign in; the screen sends the person to sign in. 400
 * `invalid_token` for a used or old link, 422 `weak_password` with the rule in the message.
 */
export function useSetPassword() {
  return useMutation({ mutationFn: async (body: { token: string; password: string }) => void (await call(client().POST('/v1/auth/set-password', { body }))), ...FORGET_AT_ONCE })
}

/** Build 2's name for {@link useSetPassword}. vendor-api does not sign in here, so it resolves with null. */
export function useAcceptInvite() {
  return useMutation({
    mutationFn: async (body: { token: string; password: string }): Promise<null> => {
      await call(client().POST('/v1/auth/set-password', { body }))
      return null
    },
    ...FORGET_AT_ONCE,
  })
}

/**
 * Changes the signed-in user's password. vendor-api ends the user's other sessions and answers with
 * a new one: call it through the session's `replaceSessionWith` (it is not shown on any screen). 400
 * `invalid_current_password`, 422 `weak_password`. It needs the access token, but the client does
 * not renew it for `/v1/auth/*` (a 401 there means a bad login), so the session does and sends the
 * call once more (`replaceSessionWith`): from here a renewal would wait for this call's own turn.
 */
export function useChangePassword() {
  return useMutation({
    mutationFn: async ({ currentPassword, newPassword, signal }: { currentPassword: string; newPassword: string; signal?: AbortSignal }): Promise<SessionIn> => {
      return callObject(client().POST('/v1/auth/change-password', { body: { current_password: currentPassword, new_password: newPassword }, signal }))
    },
    ...FORGET_AT_ONCE,
  })
}

// ---- brand page ----------------------------------------------------------------------------------

export function useSaveBrandDraft() {
  const qc = useQueryClient()
  return useWrite({
    mutationFn: async (profile: Schemas['BrandProfile'], hold) => {
      const current = await brandDraft()
      hold.check()
      try {
        const saved = await callObject(client().PUT('/v1/vendor/brand-profile', { body: draftBodyFromProfile(profile, current, assetIdForUrl) }))
        return await brandPage(saved)
      } catch (error) {
        throw brandErrors(error)
      }
    },
    onSuccess: (page) => qc.setQueryData(keys.brand, page),
  })
}

/** Puts the draft back to the live version (or to an empty page when none is live). */
export function useDiscardBrandDraft() {
  const qc = useQueryClient()
  return useWrite({
    mutationFn: async (_: void, hold) => {
      const [current, published] = await Promise.all([brandDraft(), publishedBrand()])
      hold.check()
      const body = published
        ? publishedAsBody(published)
        : { brand_name: current.brand_name, categories: current.categories ?? [], price_min_paise: current.price_min_paise, price_max_paise: current.price_max_paise }
      const saved = await callObject(client().PUT('/v1/vendor/brand-profile', { body }))
      return brandPage(saved)
    },
    onSuccess: (page: BrandPage) => qc.setQueryData(keys.brand, page),
  })
}

/**
 * Clears an old tagline the draft may still carry before it is sent (the brand page has none now).
 * The categories vendor-api asks for need nothing here: it takes them from who the store sells for.
 */
async function readyBrandDraft(hold: SessionHold): Promise<void> {
  const body = draftReadyForReview(await brandDraft())
  hold.check()
  if (body) await callObject(client().PUT('/v1/vendor/brand-profile', { body }))
}

export function useSubmitBrandPage() {
  const qc = useQueryClient()
  return useWrite({
    mutationFn: async (_: void, hold) => {
      await readyBrandDraft(hold)
      hold.check()
      await callObject(client().POST('/v1/vendor/brand-profile/submit'))
      return brandPage()
    },
    onSuccess: (page) => {
      qc.setQueryData(keys.brand, page)
      void qc.invalidateQueries({ queryKey: keys.allReviews })
      void qc.invalidateQueries({ queryKey: keys.allSubmissions })
      void qc.invalidateQueries({ queryKey: keys.summary })
    },
  })
}

// ---- products ------------------------------------------------------------------------------------

// Writes to one product go one after another, so a photo upload and an autosave never PUT over
// each other (a PUT replaces the whole revision).
const productQueues = new Map<string, Promise<unknown>>()

function serially<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = productQueues.get(key) ?? Promise.resolve()
  const next = previous.catch(() => undefined).then(task)
  productQueues.set(key, next)
  void next.then(
    () => productQueues.get(key) === next && productQueues.delete(key),
    () => productQueues.get(key) === next && productQueues.delete(key),
  )
  return next
}

/**
 * Changes a product with a whole-content PUT. The product is read fresh and only this change is
 * applied to it, with the `version` just read: if another tab saved in between, vendor-api
 * answers 409 `version_conflict` and nothing is saved. Then the product is read once more and this
 * change applied again, so the other tab's other changes survive. A second conflict is the
 * editor's to show. `signal` cancels it until it is sent.
 */
async function putContent(qc: QueryClient, id: string, change: (raw: ProductOut) => ReturnType<typeof contentFromInput>, hold: SessionHold, signal?: AbortSignal): Promise<Product> {
  return serially(id, async () => {
    for (let attempt = 1; ; attempt += 1) {
      const raw = await fetchProductRaw(id)
      hold.check()
      try {
        const body = { ...change(raw), ...(Number.isInteger(raw.version) && raw.version > 0 ? { version: raw.version } : {}) }
        const saved = await untilAllowed(() => callObject(client().PUT('/v1/vendor/products/{product_id}', { params: { path: { product_id: id } }, body })), signal)
        return remember(qc, saved, hold)
      } catch (error) {
        if (attempt === 1 && error instanceof ApiError && error.code === 'version_conflict') continue
        // In review, archived or changed again meanwhile: readers should read it again.
        if (error instanceof ApiError && error.status === 409) qc.removeQueries({ queryKey: keys.productRaw(id) })
        throw submitErrors(error)
      }
    }
  })
}

function useProductWrite<TVars>(send: (vars: TVars, hold: SessionHold) => Promise<Schemas['Product']>) {
  const qc = useQueryClient()
  return useWrite({
    mutationFn: send,
    onSuccess: (product) => {
      qc.setQueryData(keys.product(product.id), product)
      // Counts first: the list's refetch reads them, and must not reuse the old ones.
      void qc.invalidateQueries({ queryKey: keys.counts })
      void qc.invalidateQueries({ queryKey: keys.allProducts })
      void qc.invalidateQueries({ queryKey: keys.summary })
      void qc.invalidateQueries({ queryKey: keys.allReviews })
      void qc.invalidateQueries({ queryKey: keys.allSubmissions })
      void qc.invalidateQueries({ queryKey: keys.me })
    },
  })
}

/** Creates a draft; vendor-api makes its codes. */
export function useCreateProduct() {
  const qc = useQueryClient()
  return useProductWrite(async (input: Schemas['ProductInput'], hold) => {
    try {
      const raw = await untilAllowed(() => callObject(client().POST('/v1/vendor/products', { body: createBodyFromInput(input) })))
      return remember(qc, raw, hold)
    } catch (error) {
      throw submitErrors(error)
    }
  })
}

export function useUpdateProduct(id: string) {
  const qc = useQueryClient()
  return useProductWrite((input: Schemas['ProductInput'], hold) => putContent(qc, id, (raw) => contentFromInput(input, raw), hold))
}

/** Sends for review. A 422 lists every missing requirement under the editor's keys (SubmitRequirement). */
export function useSubmitProduct(id: string) {
  const qc = useQueryClient()
  return useProductWrite((_: void, hold) =>
    serially(id, async () => {
      hold.check()
      try {
        return remember(qc, await untilAllowed(() => callObject(client().POST('/v1/vendor/products/{product_id}/submit', { params: { path: { product_id: id } } }))), hold)
      } catch (error) {
        throw submitErrors(error)
      }
    }),
  )
}

/**
 * Archives a product (`DELETE`). vendor-api removes a product that was never sent for review and
 * archives the rest; either way the seller sees it archived. 409 `product_in_review` while in review.
 */
export function useArchiveProduct(id: string) {
  const qc = useQueryClient()
  return useProductWrite((_: void, hold) =>
    serially(id, async () => {
      const before = qc.getQueryData<Product>(keys.product(id)) ?? productFromApi(await fetchProductRaw(id))
      hold.check()
      await untilAllowed(() => call(client().DELETE('/v1/vendor/products/{product_id}', { params: { path: { product_id: id } } })))
      try {
        return remember(qc, await fetchProductRaw(id), hold)
      } catch (error) {
        if (!notFound(error)) throw error
        qc.removeQueries({ queryKey: keys.productRaw(id) })
        const now = new Date().toISOString()
        return { ...before, status: 'archived', updated_at: now, history: [{ at: now, event: 'archived' }, ...before.history] } satisfies Product
      }
    }),
  )
}

export function useRemoveProductImage(id: string) {
  const qc = useQueryClient()
  return useProductWrite((imageId: string, hold) => putContent(qc, id, (raw) => removeImage(contentFromInput({}, raw), imageId), hold))
}

const KIND: Record<UploadPurpose, AssetKind> = { logo: 'brand_logo', cover: 'brand_banner', product: 'product_image', size_chart: 'size_chart' }

/** Sign → upload to Cloudinary → register (main's pipeline, api/uploads/upload.ts), which stops before registering in another seller's account. */
async function upload(file: File, purpose: UploadPurpose, hold: SessionHold, options: { signal?: AbortSignal; onProgress?: (fraction: number) => void } = {}): Promise<UploadedImage> {
  const register: typeof defaultDeps.register = async (publicId, signal) => {
    hold.check()
    return defaultDeps.register(publicId, signal)
  }
  const asset = await uploadImage(file, KIND[purpose], { signal: options.signal ?? new AbortController().signal, onProgress: options.onProgress, deps: { ...defaultDeps, register } })
  rememberAsset(asset.url, asset.id)
  return { key: asset.id, url: asset.url }
}

type PhotoUpload = { file: File; angle: PhotoAngle; signal?: AbortSignal; onProgress?: (fraction: number) => void }

async function attachPhoto(qc: QueryClient, productId: string, { file, angle, signal, onProgress }: PhotoUpload, hold: SessionHold): Promise<Product> {
  const { key } = await upload(file, 'product', hold, { signal, onProgress })
  // Cancelled after the image host had it: it is registered, but not put on the product.
  if (signal?.aborted) throw new DOMException('The upload was cancelled.', 'AbortError')
  return putContent(qc, productId, (raw) => addImage(contentFromInput({}, raw), { assetId: key, angle }), hold, signal)
}

/** Uploads a photo into a slot. `signal` cancels it (an AbortError); `onProgress` reports 0 to 1 while the file is sent. */
export function useAddProductImage(id: string) {
  const qc = useQueryClient()
  return useProductWrite((photo: PhotoUpload, hold) => attachPhoto(qc, id, photo, hold))
}

// The same upload for any product, chosen per call: photos picked after a bulk import are matched
// to the new drafts by name (matchPhotoFile in src/lib/catalog.ts), then attached one by one.
export function useAttachProductPhoto() {
  const qc = useQueryClient()
  return useProductWrite(({ productId, ...photo }: PhotoUpload & { productId: string }, hold) => attachPhoto(qc, productId, photo, hold))
}

// Moves a photo to another slot ("Make main photo" = angle 'front'); a taken named slot swaps.
export function useMoveProductImage(id: string) {
  const qc = useQueryClient()
  return useProductWrite(({ imageId, angle }: { imageId: string; angle: Schemas['PhotoAngle'] }, hold) =>
    putContent(qc, id, (raw) => moveImage(contentFromInput({}, raw), imageId, angle), hold),
  )
}

// Swaps two photos' places in the order (two extras: they share a slot, so there is no slot to move to).
export function useSwapProductImages(id: string) {
  const qc = useQueryClient()
  return useProductWrite(({ imageId, withId, side }: { imageId: string; withId: string; side: 'before' | 'after' }, hold) =>
    putContent(qc, id, (raw) => swapImages(contentFromInput({}, raw), imageId, withId, side), hold),
  )
}

/** Sends or archives several products, one call each in turn, and reports each one. */
export function useBulkProducts() {
  const qc = useQueryClient()
  return useWrite({
    mutationFn: async ({ action, ids }: { action: 'submit' | 'archive'; ids: string[] }, hold): Promise<BulkResult> => {
      const results: BulkResult['results'] = []
      for (const id of ids) {
        try {
          await serially(id, async () => {
            hold.check()
            await untilAllowed<unknown>(() =>
              action === 'submit'
                ? call(client().POST('/v1/vendor/products/{product_id}/submit', { params: { path: { product_id: id } } }))
                : call(client().DELETE('/v1/vendor/products/{product_id}', { params: { path: { product_id: id } } })),
            )
          })
          results.push({ id, ok: true })
        } catch (error) {
          // A 429 that comes this far: the session ended while the call was held (untilAllowed).
          if (!(error instanceof ApiError) || error.status === 429) {
            if (results.length === 0) throw error
            // The connection or the session went after some had gone: say which, and do not try the rest one by one.
            const message = error instanceof Error ? error.message : undefined
            results.push(...ids.slice(results.length).map((left) => ({ id: left, ok: false as const, message })))
            break
          }
          const mapped = submitErrors(error) as ApiError
          const title = qc.getQueryData<Product>(keys.product(id))?.title
          const first = Object.values(mapped.fields)[0] ?? mapped.message
          results.push({ id, ok: false, code: error.code, message: title ? `${title}: ${first}` : first })
        }
        // Opened again, a product is read afresh: the copy from before would still offer to send it.
        qc.removeQueries({ queryKey: keys.productRaw(id) })
        qc.removeQueries({ queryKey: keys.product(id), type: 'inactive' })
        void qc.invalidateQueries({ queryKey: keys.product(id), refetchType: 'none' })
      }
      return { results }
    },
    // Also after a failure: the server may have acted on a call whose answer was lost.
    onSettled: () => {
      // Counts first: the list's refetch reads them, and must not reuse the old ones.
      void qc.invalidateQueries({ queryKey: keys.counts })
      void qc.invalidateQueries({ queryKey: keys.allProducts })
      void qc.invalidateQueries({ queryKey: keys.summary })
      void qc.invalidateQueries({ queryKey: keys.allReviews })
      void qc.invalidateQueries({ queryKey: keys.allSubmissions })
    },
  })
}

// ---- uploads -------------------------------------------------------------------------------------

/**
 * Uploads one image for a brand logo or cover, a product photo or a size chart, through main's
 * pipeline (sign → Cloudinary → register). `key` is the asset id. Fails with an `UploadError`
 * whose message is written for sellers.
 */
export function useUploadImage() {
  return useWrite({
    mutationFn: ({ file, purpose, signal, onProgress }: { file: File; purpose: UploadPurpose; signal?: AbortSignal; onProgress?: (fraction: number) => void }, hold) =>
      upload(file, purpose, hold, { signal, onProgress }),
  })
}

// ---- bulk import ---------------------------------------------------------------------------------

/** The template (CSV), as text. */
export function useImportTemplate() {
  return useMutation({ mutationFn: async () => (await downloadImportTemplate({ format: 'csv' })).text(), networkMode: 'always' })
}

/** The template as a file to save, for main's import screen. */
export function useDownloadImportTemplate() {
  return useMutation({ mutationFn: (format: 'csv' | 'xlsx' = 'csv') => downloadImportTemplate({ format }) })
}

const FILE_PROBLEMS = new Set(['missing_columns', 'duplicate_columns', 'too_many_rows', 'invalid_file', 'empty_file'])

/** Checks a file without importing anything (`mode=validate`) and keeps it for {@link useCommitImport}. */
export function useStartImport() {
  const qc = useQueryClient()
  return useWrite({
    // Offline the request fails and the screen says so, instead of waiting without a word.
    networkMode: 'always',
    mutationFn: async (file: File, hold) => {
      importSeq += 1
      const id = `import-${importSeq}`
      let job: ImportJob
      try {
        job = importJobFromReport(id, file.name, await importProducts(file, { mode: 'validate' }))
      } catch (error) {
        // A problem with the whole file is the job's failure, shown like Build 2's "failed" check.
        if (!(error instanceof ApiError && error.status === 422 && FILE_PROBLEMS.has(error.code))) throw error
        job = { id, status: 'failed', file_name: file.name, total_rows: 0, ok_rows: 0, ok_products: 0, unchanged: 0, error_rows: 0, errors: [{ row: 1, product: null, column: WHOLE_ROW, field: null, code: error.code, message: error.message }], ignored_columns: [], errors_truncated: false }
      }
      importJobs.set(id, { file, job })
      if (hold.isSame()) qc.setQueryData(keys.importJob(id), job)
      return { job_id: id }
    },
  })
}

/** Imports the checked file's ready rows as drafts and names them, so photos can be matched by name. */
export function useCommitImport() {
  const qc = useQueryClient()
  return useWrite({
    networkMode: 'always',
    mutationFn: async (jobId: string, hold): Promise<ImportCommit> => {
      const found = importJobs.get(jobId)
      if (!found) throw new ApiError({ status: 404, code: 'import_not_found', message: 'That import has ended. Upload the file again.' })
      if (found.job.status === 'committed') throw new ApiError({ status: 409, code: 'already_imported', message: 'These products were imported already.' })
      const report: ImportReportOut = await importProducts(found.file, { mode: 'import' })
      const job = { ...importJobFromReport(jobId, found.file.name, report), status: 'committed' as const }
      importJobs.set(jobId, { ...found, job })
      if (hold.isSame()) qc.setQueryData(keys.importJob(jobId), job)
      return importCommitFromReport(report)
    },
    onSuccess: () => {
      // Counts first: the list's refetch reads them, and must not reuse the old ones.
      void qc.invalidateQueries({ queryKey: keys.counts })
      void qc.invalidateQueries({ queryKey: keys.allProducts })
      void qc.invalidateQueries({ queryKey: keys.summary })
      void qc.invalidateQueries({ queryKey: keys.me })
    },
  })
}

/** One run of main's validate-first import, with the whole report. `validate` writes nothing. */
export function useRunImport() {
  const qc = useQueryClient()
  return useWrite({
    mutationFn: async ({ file, mode }: { file: File; mode: ImportMode }): Promise<ImportReport> => importReportFromApi(await importProducts(file, { mode })),
    onSuccess: (report) => {
      if (!report.committed) return
      // Counts first: the list's refetch reads them, and must not reuse the old ones.
      void qc.invalidateQueries({ queryKey: keys.counts })
      void qc.invalidateQueries({ queryKey: keys.allProducts })
      void qc.invalidateQueries({ queryKey: keys.summary })
    },
  })
}

/** {@link useRunImport} with `mode=validate`. */
export function useValidateImport() {
  return useMutation({ mutationFn: async (file: File): Promise<ImportReport> => importReportFromApi(await importProducts(file, { mode: 'validate' })) })
}

// ---- store details, commission, size charts ------------------------------------------------------

// What each PUT store-details/{section} takes. pay_on_delivery is saved as section 'payment'.
export type StoreSectionInput = {
  brand: Schemas['StoreBrandInput']
  contact: Schemas['Contact']
  delivery: Schemas['Delivery']
  returns: Schemas['Returns']
  payment: Schemas['PayOnDelivery']
  payout: Schemas['PayoutChange']
  business: Schemas['BusinessDetails']
}
export type StoreSectionSave = { [K in StoreSection]: { section: K; body: StoreSectionInput[K] } }[StoreSection]

function putStoreSection(save: StoreSectionSave) {
  const c = client()
  switch (save.section) {
    case 'brand': return c.PUT('/v1/vendor/store-details/brand', { body: save.body })
    case 'contact': return c.PUT('/v1/vendor/store-details/contact', { body: save.body })
    case 'delivery': return c.PUT('/v1/vendor/store-details/delivery', { body: save.body })
    case 'returns': return c.PUT('/v1/vendor/store-details/returns', { body: save.body })
    case 'payment': return c.PUT('/v1/vendor/store-details/payment', { body: save.body })
    case 'payout': return c.PUT('/v1/vendor/store-details/payout', { body: save.body })
    case 'business': return c.PUT('/v1/vendor/store-details/business', { body: save.body })
  }
}

// Saves one section; answers with the whole StoreDetails (missing, complete). A 422 is an ApiError
// whose `fields` are keyed like the section body ("pickup_address.pin"). A payout carries the
// owner's password (vendor-api issue 381): a wrong one is 400 `invalid_current_password` and changes
// nothing; too many wrong ones are 429 `rate_limited`. The call holds a password and an account
// number, so it is dropped from the cache once nothing watches it.
export function useSaveStoreSection() {
  const qc = useQueryClient()
  return useWrite({
    ...FORGET_AT_ONCE,
    mutationFn: async (save: StoreSectionSave) => {
      try {
        return storeDetailsFromApi(await callObject(putStoreSection(save)))
      } catch (error) {
        throw storeErrors(error)
      }
    },
    onSuccess: (details) => {
      qc.setQueryData(keys.storeDetails, details)
      // setup.store_details, and whether products can be sent for review.
      void qc.invalidateQueries({ queryKey: keys.me })
    },
  })
}

/** The brand's commission (`GET /v1/vendor/commission`). `useMe` carries it too, as `vendor.commission`. */
export function useCommission(enabled = true) {
  return useQuery<Commission>({
    queryKey: keys.commission,
    enabled,
    queryFn: async ({ signal }) => commissionFromApi(await callObject(client().GET('/v1/vendor/commission', { signal }))),
  })
}

/**
 * What a commission rate may be (`GET /v1/public/commission-rules`, no token): Shazlo's rules in
 * vendor-api's database (issue 351), for sign-up's rate field before any account exists (signed in, the
 * commission carries them). Until they arrive, or if they cannot, the adapter's fallback rules:
 * vendor-api checks every rate itself.
 */
export function useCommissionRules(): CommissionRules {
  const rules = useQuery<CommissionRules>({
    queryKey: keys.commissionRules,
    staleTime: SHARED_MS,
    queryFn: async ({ signal }) => commissionRulesFromApi(await callObject(client().GET('/v1/public/commission-rules', { signal }))),
  })
  return rules.data ?? commissionRulesFromApi(undefined)
}

// Proposes a commission rate in basis points (1250 = 12.5%; parsePercent in src/lib/commission.ts).
// Owner only (403 `forbidden` for staff). A 422 names `rate_bps`: outside the commission rules
// (range or decimals, issue 351) or `same_as_agreed` for the rate already agreed. The agreed rate stays
// until Shazlo decides.
export function useProposeCommission() {
  const qc = useQueryClient()
  return useWrite({
    mutationFn: async (rateBps: number): Promise<Commission> => commissionFromApi(await callObject(client().POST('/v1/vendor/commission/proposal', { body: { rate_bps: rateBps } }))),
    onSuccess: (next) => {
      qc.setQueryData(keys.commission, next)
      qc.setQueryData<Me>(keys.me, (me) => (me ? { ...me, vendor: { ...me.vendor, commission: next, commission_bps: next.agreed_bps } } : me))
      void qc.invalidateQueries({ queryKey: keys.me })
    },
  })
}

export function useSaveSizeChart(group: Schemas['SizeChartGroup']) {
  const qc = useQueryClient()
  return useWrite({
    mutationFn: async (input: SizeChartInput, hold) => {
      const current = qc.getQueryData<SizeChartOut>(keys.sizeChartRaw(group)) ?? (await sizeChartRaw(qc, group, hold))
      hold.check()
      const saved = await callObject(client().PUT('/v1/vendor/size-charts/{group}', { params: { path: { group } }, body: sizeChartBody(input, current, assetIdForUrl) }))
      rememberAsset(saved.photo_url, saved.photo_asset_id)
      if (hold.isSame()) qc.setQueryData(keys.sizeChartRaw(group), saved)
      return sizeChartFromApi(saved, group)
    },
    onSuccess: (chart) => qc.setQueryData(keys.sizeChart(chart.group), chart),
  })
}

// ---- review decisions (main's submissions) -------------------------------------------------------

export interface SubmissionParams {
  status?: SubmissionStatus | 'all'
  subject?: 'brand_profile' | 'product'
  limit?: number
  offset?: number
}

/** Everything sent for review and what came of it, newest first, with the reviewer's reasons. */
export function useSubmissions(params: SubmissionParams = {}) {
  return useQuery<SubmissionPage>({
    queryKey: keys.submissions(params),
    queryFn: async ({ signal }) => {
      const page = await callObject(client().GET('/v1/vendor/submissions', { params: { query: { ...params } }, signal }))
      return {
        items: (Array.isArray(page.items) ? page.items : []).map(submissionFromApi),
        total: Number.isInteger(page.total) ? page.total : 0,
        limit: Number.isInteger(page.limit) ? page.limit : (params.limit ?? 25),
        offset: Number.isInteger(page.offset) ? page.offset : (params.offset ?? 0),
      }
    },
    placeholderData: keepPreviousData,
  })
}

// ---- team (owners only) --------------------------------------------------------------------------

/** The vendor's users. 403 `forbidden` for staff. */
export function useTeam(enabled = true) {
  return useQuery<TeamUser[]>({
    queryKey: keys.team,
    enabled,
    queryFn: async ({ signal }) => {
      const users = await call(client().GET('/v1/vendor/users', { signal }))
      if (!Array.isArray(users)) throw unreadable()
      return users.map(teamUserFromApi)
    },
  })
}

/** Invites a staff member by email. Always accepted, so it never says whether the address has an account. */
export function useInviteUser() {
  const qc = useQueryClient()
  return useWrite({
    mutationFn: async (email: string) => void (await call(client().POST('/v1/vendor/users', { body: { email: email.trim() } }))),
    onSuccess: () => void qc.invalidateQueries({ queryKey: keys.team }),
  })
}

/** Sends an invitation again. 409 `not_invited` once the person has set a password. */
export function useResendInvite() {
  return useMutation({
    mutationFn: async (userId: string) => void (await call(client().POST('/v1/vendor/users/{user_id}/resend-invite', { params: { path: { user_id: userId } } }))),
  })
}

/** Turns a user off (they are signed out everywhere) or back on. 409 `cannot_disable_self`. */
export function useSetUserDisabled() {
  const qc = useQueryClient()
  return useWrite({
    mutationFn: async ({ userId, disabled }: { userId: string; disabled: boolean }): Promise<TeamUser> =>
      teamUserFromApi(await callObject(client().PATCH('/v1/vendor/users/{user_id}', { params: { path: { user_id: userId } }, body: { disabled } }))),
    onSuccess: (user) => {
      qc.setQueryData<TeamUser[]>(keys.team, (team) => team?.map((u) => (u.id === user.id ? user : u)))
      void qc.invalidateQueries({ queryKey: keys.team })
    },
  })
}

// ---- orders (issue 459) -------------------------------------------------------------------------------

// vendor-api holds a copy of each order that Core's events keep up to date, and Core owns every
// order's state. So an action shows what Core answered, and reads again until the copy has it.

/** A new order can arrive while the seller is on another page: the count is read again this often. */
const NEW_ORDERS_EVERY_MS = 60_000
/** While the copy is behind Core's answer, the order is read again this often. */
const AWAITING_EVERY_MS = 5_000

export const ORDER_PAGE_SIZE = 10
/** vendor-api pages at most 100,000 orders in (`offset`). */
export const ORDER_MAX_PAGE = 100_000 / ORDER_PAGE_SIZE

/** How many orders wait to be confirmed, and by when the first must be. */
export function useNewOrders() {
  return useQuery<NewOrders>({
    queryKey: keys.newOrders,
    queryFn: async ({ signal }) => {
      const page = await callObject(client().GET('/v1/vendor/orders', { params: { query: { status: 'placed', limit: 1 } }, signal }))
      return { count: Number.isInteger(page.total) ? page.total : 0, next_due_at: page.next_confirmation_due_at ?? null }
    },
    refetchInterval: NEW_ORDERS_EVERY_MS,
  })
}

export function useOrders(status: OrderStatus | undefined, page: number) {
  const key = keys.orders(status, page)
  return useQuery<OrderPage>({
    queryKey: key,
    // A new order, or one that a colleague moved on, shows while the list stays open.
    refetchInterval: NEW_ORDERS_EVERY_MS,
    // Offline the read fails and the screen says so, instead of waiting without a word.
    networkMode: 'always',
    queryFn: async ({ signal }) => {
      const query = { ...(status ? { status } : {}), limit: ORDER_PAGE_SIZE, offset: (page - 1) * ORDER_PAGE_SIZE }
      const answer = await callObject(client().GET('/v1/vendor/orders', { params: { query }, signal }))
      if (!Array.isArray(answer.items)) throw unreadable()
      return { items: answer.items, total: answer.total }
    },
    // The old page stays while the next one loads. Another tab's orders do not: shown under this
    // one, or as "none", they would be wrong.
    placeholderData: (previous, previousQuery) => (previousQuery?.queryKey[1] === key[1] ? previous : undefined),
  })
}

// Core's answer to an action laid over the order as the copy still has it. Once the copy reaches
// that version the answer no longer counts.
function withAnswer(order: Omit<OrderDetail, 'awaiting_update'>, answer: OrderState | undefined): OrderDetail {
  if (!answer || answer.version <= order.version) return { ...order, awaiting_update: false }
  const over = answer.status === 'cancelled' || answer.status === 'refunded'
  return {
    ...order,
    status: answer.status,
    payment_status: answer.payment_status,
    // A cancelled or refunded order has nothing left to deliver: no number to call.
    customer_phone: over ? null : order.customer_phone,
    awaiting_update: true,
  }
}

export function useOrder(id: string, enabled = true) {
  const qc = useQueryClient()
  return useQuery<OrderDetail>({
    queryKey: keys.order(id),
    enabled,
    networkMode: 'always',
    queryFn: async ({ signal }) => {
      const order = await callObject(client().GET('/v1/vendor/orders/{order_id}', { params: { path: { order_id: id } }, signal }))
      if (!Array.isArray(order.items)) throw unreadable()
      const read = withAnswer(order, qc.getQueryData<OrderState>(keys.orderAnswer(id)))
      // The copy has just caught up with Core's answer: so have its history and the lists.
      if (!read.awaiting_update && qc.getQueryData<OrderDetail>(keys.order(id))?.awaiting_update) {
        void qc.invalidateQueries({ queryKey: keys.orderHistory(id) })
        void qc.invalidateQueries({ queryKey: keys.allOrders })
      }
      return read
    },
    refetchInterval: (query) => (query.state.data?.awaiting_update ? AWAITING_EVERY_MS : false),
  })
}

export function useOrderHistory(id: string, enabled = true) {
  return useQuery<OrderHistoryEntry[]>({
    queryKey: keys.orderHistory(id),
    enabled,
    networkMode: 'always',
    queryFn: async ({ signal }) => {
      const answer = await callObject(client().GET('/v1/vendor/orders/{order_id}/events', { params: { path: { order_id: id } }, signal }))
      if (!Array.isArray(answer.events)) throw unreadable()
      return answer.events
    },
  })
}

/** Reads the order, its history and the lists again (after a refusal, or when the seller asks). */
export function useRefreshOrder(id: string) {
  const qc = useQueryClient()
  return () => {
    void qc.invalidateQueries({ queryKey: keys.orderHistory(id) })
    void qc.invalidateQueries({ queryKey: keys.allOrders })
    return qc.refetchQueries({ queryKey: keys.order(id) }, { throwOnError: true })
  }
}

const orderActionKey = (id: string) => ['order-action', id] as const

/** Whether an action on this order is still under way, also one sent before the page was left. */
export function useOrderActionPending(id: string) {
  return useIsMutating({ mutationKey: orderActionKey(id) }) > 0
}

/**
 * Asks for an order to be confirmed, shipped or cancelled. Never sent again by itself: an answer
 * that does not arrive may still have been saved, and the screen says so.
 */
export function useOrderAction(id: string) {
  const qc = useQueryClient()
  return useWrite({
    mutationKey: orderActionKey(id),
    // Offline it fails at once, instead of waiting and being sent later without a word.
    networkMode: 'always',
    mutationFn: async (input: OrderAction): Promise<OrderState> => {
      const params = { path: { order_id: id } }
      const answer = await callObject(
        input.action === 'confirm'
          ? client().POST('/v1/vendor/orders/{order_id}/confirm', { params })
          : input.action === 'ship'
            ? client().POST('/v1/vendor/orders/{order_id}/ship', { params, body: input.body })
            : client().POST('/v1/vendor/orders/{order_id}/cancel', { params, body: input.body }),
      )
      if (typeof answer.status !== 'string' || !Number.isInteger(answer.version)) throw unreadable()
      return answer
    },
    onSuccess: (answer) => {
      // Kept until the seller signs out, which clears the cache.
      qc.setQueryDefaults(keys.allOrderAnswers, { gcTime: Infinity })
      qc.setQueryData(keys.orderAnswer(id), answer)
      qc.setQueryData<OrderDetail>(keys.order(id), (order) => order && withAnswer(order, answer))
      void qc.invalidateQueries({ queryKey: keys.order(id) })
      void qc.invalidateQueries({ queryKey: keys.orderHistory(id) })
      void qc.invalidateQueries({ queryKey: keys.allOrders })
    },
    // Whatever was answered, or not: what is kept is read again the next time it is shown.
    onSettled: () => {
      for (const queryKey of [keys.order(id), keys.orderHistory(id), keys.allOrders]) void qc.invalidateQueries({ queryKey, refetchType: 'none' })
    },
  })
}
