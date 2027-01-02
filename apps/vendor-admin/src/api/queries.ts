import { keepPreviousData, useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useMemo } from 'react'
import { useRuntime } from '../runtime/runtime'
import { ApiError, type Api } from './http'
import type { ApiPaths } from './client'
import { approveInBatches } from './adapters/approvals'
import { afterDecision, neighboursIn, toBrandReview, toDecision, toPolicies, toProductReview } from './adapters/review'
import { toCommission, withCommission } from './adapters/commission'
import { isEventId, joinOutbox, OUTBOX_PAGE_SIZE, toOutboxDetail, toOutboxSlice } from './adapters/outbox'
import { sizeChartGroupOf, toSizeChart } from './adapters/sizeCharts'
import { toAdminSummary } from './adapters/summary'
import { toSummary, toVendorDetail, toVendorPage } from './adapters/vendors'
import { joinSlices, nextCursor, nextOffset, QUEUE_MAX_PAGE_SIZE, QUEUE_PAGE_SIZE, toQueueSlice, type QueueSlice } from './adapters/queue'
import type * as M from './model'


export type QueueFilters = { kind?: M.ItemKind; vendor?: string; q?: string; submitted?: 'today' | '24h' | 'older'; resubmissions?: boolean; sort?: 'oldest' | 'newest' }
export type VendorFilters = { status?: M.VendorStatus; q?: string; city?: string; sort?: 'name' | 'newest' | 'products'; commission?: M.CommissionState }

export const keys = {
  summary: ['summary'] as const,
  queue: (f: QueueFilters) => ['queue', f] as const,
  allQueue: ['queue'] as const,
  queueOrder: ['queue', 'order'] as const,
  review: (reviewId: string) => ['review', reviewId] as const,
  allReviews: ['review'] as const,
  storeDetails: (vendorId: string) => ['store-details', vendorId] as const,
  sizeChart: (vendorId: string, group: string) => ['size-chart', vendorId, group] as const,
  vendors: (f: VendorFilters) => ['vendors', f] as const,
  allVendors: ['vendors'] as const,
  vendorCounts: ['vendors', 'counts'] as const,
  vendor: (id: string) => ['vendor', id] as const,
  allVendorPages: ['vendor'] as const,
  outbox: (status?: M.OutboxStatus) => ['outbox', status ?? 'all'] as const,
  outboxEvent: (id: string) => ['outbox', 'event', id] as const,
  allOutbox: ['outbox'] as const,
  orders: (status?: M.OrderStatus) => ['orders', status ?? 'all'] as const,
  allOrders: ['orders'] as const,
  order: (id: string) => ['order', id] as const,
}

// After any decision the queue, the counts and publishing all change.
function useInvalidateAfterDecision() {
  const qc = useQueryClient()
  return () => {
    for (const key of [keys.allQueue, keys.summary, keys.allOutbox, keys.allVendors]) void qc.invalidateQueries({ queryKey: key })
  }
}

export function useSummary() {
  const { api } = useRuntime()
  return useQuery({ queryKey: keys.summary, queryFn: async () => toAdminSummary(await api.call((c) => c.GET('/v1/admin/summary'))) })
}

// Paged by cursor, not by offset: an item decided between two requests moves no other (#336).
async function fetchQueueSlice(api: Api<ApiPaths>, filters: QueueFilters, after: string | undefined, limit: number): Promise<QueueSlice> {
  const wire = await api.call((c) => c.GET('/v1/admin/queue', { params: { query: { ...filters, limit, after } } }))
  return toQueueSlice(wire)
}

// The queue a page at a time, joined into one list as "Show more" loads the next. `counts`, `vendors`
// and `total` describe the whole waiting queue as of the newest request.
export function useQueue(filters: QueueFilters) {
  const { api } = useRuntime()
  return useInfiniteQuery({
    queryKey: keys.queue(filters),
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => fetchQueueSlice(api, filters, pageParam, QUEUE_PAGE_SIZE),
    getNextPageParam: nextCursor,
    select: (data) => joinSlices(data.pages),
    placeholderData: keepPreviousData,
  })
}

// Every item that matches the filters, not just the pages on screen: the CSV export. Pages are
// fetched one after another at the server's largest size.
export async function fetchEveryQueueItem(api: Api<ApiPaths>, filters: QueueFilters): Promise<M.QueueItem[]> {
  const slices: QueueSlice[] = []
  let after: string | undefined
  do {
    const slice: QueueSlice = await fetchQueueSlice(api, filters, after, QUEUE_MAX_PAGE_SIZE)
    slices.push(slice)
    // A cursor that does not move would ask for the same page for ever.
    if (after !== undefined && slice.next_after === after) throw new ApiError(0, 'bad_page', 'The queue could not be read to the end. Try again.')
    after = nextCursor(slice)
  } while (after !== undefined)
  return joinSlices(slices).items
}

// Every item that matches the filters, as one query (the dashboard's brands with products waiting).
// Its key starts with the queue's, so a decision refreshes it with the queue.
export function useEveryQueueItem(filters: QueueFilters) {
  const { api } = useRuntime()
  return useQuery({ queryKey: [...keys.queue(filters), 'every'] as const, queryFn: () => fetchEveryQueueItem(api, filters) })
}

// The queue's own order (oldest first, one page of the most the server returns), kept for the review
// pages: the item before and after the one on screen are its neighbours. Past the first page of a very
// long queue a page simply has no neighbours.
export function useQueueOrder() {
  const { api } = useRuntime()
  return useQuery({ queryKey: keys.queueOrder, queryFn: () => fetchQueueSlice(api, {}, undefined, QUEUE_MAX_PAGE_SIZE) })
}

// One review as vendor-api has it; the two screens read it as a product or as a brand page.
export function useReviewDetail(reviewId: string) {
  const { api } = useRuntime()
  return useQuery({
    queryKey: keys.review(reviewId),
    queryFn: () => api.call((c) => c.GET('/v1/admin/reviews/{review_id}', { params: { path: { review_id: reviewId } } })),
  })
}

// What the page needs of a query: its data (once adapted), whether it is loading or failed, and a retry.
type ReviewQuery<T> = { data: T | undefined; isPending: boolean; isError: boolean; error: Error | null; refetch: () => Promise<unknown> }

// A review of the wrong kind for the page (a brand page opened as a product) is "not found", like an unknown id.
const wrongKind = () => new ApiError(404, 'review_not_found', 'Review not found')

function adapted<T>(detail: ReturnType<typeof useReviewDetail>, data: T | null | undefined): ReviewQuery<T> {
  const mismatch = detail.data !== undefined && data === null
  return { data: data ?? undefined, isPending: detail.isPending, isError: detail.isError || mismatch, error: detail.error ?? (mismatch ? wrongKind() : null), refetch: detail.refetch }
}

export function useProductReview(reviewId: string): ReviewQuery<M.ProductReview> {
  const { api } = useRuntime()
  const detail = useReviewDetail(reviewId)
  const order = useQueueOrder()
  const items = order.data?.items
  // The seller's current size chart for this product type; the page still opens if it cannot be read.
  const vendorId = detail.data?.vendor.id
  const group = sizeChartGroupOf(detail.data?.content.content.category)
  const chart = useQuery({
    queryKey: keys.sizeChart(vendorId ?? '', group ?? ''),
    queryFn: () => api.call((c) => c.GET('/v1/admin/vendors/{vendor_id}/size-charts/{group}', { params: { path: { vendor_id: vendorId!, group: group! } } })),
    enabled: vendorId !== undefined && group !== null,
    retry: false,
  })
  const data = useMemo(() => {
    const review = detail.data ? toProductReview(detail.data, neighboursIn(items ?? [], reviewId)) : undefined
    if (!review) return review
    // Unknown (a type with no chart, still loading, or not readable) is not the same as none saved.
    const size_chart = chart.data ? toSizeChart(chart.data, review.submitted.product_type) : undefined
    return { ...review, submitted: { ...review.submitted, size_chart } }
  }, [detail.data, items, reviewId, chart.data])
  return adapted(detail, data)
}

export function useBrandReview(reviewId: string): ReviewQuery<M.BrandReview> {
  const { api } = useRuntime()
  const detail = useReviewDetail(reviewId)
  const order = useQueueOrder()
  const items = order.data?.items
  // Returns and delivery are the vendor's store details; the page still opens if they cannot be read.
  const vendorId = detail.data?.vendor.id
  const store = useQuery({
    queryKey: keys.storeDetails(vendorId ?? ''),
    queryFn: () => api.call((c) => c.GET('/v1/admin/vendors/{vendor_id}/store-details', { params: { path: { vendor_id: vendorId! } } })),
    enabled: vendorId !== undefined,
    retry: false,
  })
  const policies = useMemo(() => toPolicies(store.data), [store.data])
  const data = useMemo(() => (detail.data ? toBrandReview(detail.data, neighboursIn(items ?? [], reviewId), policies) : undefined), [detail.data, items, reviewId, policies])
  return adapted(detail, data)
}

// Approve and send back run against the version the reviewer looked at: if the seller changed the
// submission since, vendor-api refuses with 409 `stale_review` instead of approving what nobody saw.
function useDecide<Body>(reviewId: string, action: 'approve' | 'reject', version: number | undefined) {
  const { api } = useRuntime()
  const invalidate = useInvalidateAfterDecision()
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async (body: Body) => {
      if (version === undefined) throw new Error('The review has not loaded.')
      const path = { params: { path: { review_id: reviewId } } }
      const detail = await (action === 'approve'
        ? api.call((c) => c.POST('/v1/admin/reviews/{review_id}/approve', { ...path, body: { version } }))
        : api.call((c) => c.POST('/v1/admin/reviews/{review_id}/reject', { ...path, body: { version, ...(body as M.RejectBody) } })))
      // The item leaves the queue with this decision, so the page it offers next is worked out from the queue as it was.
      return toDecision(detail, afterDecision(qc.getQueryData<QueueSlice>(keys.queueOrder)?.items ?? [], reviewId))
    },
    onSuccess: () => {
      invalidate()
      void qc.invalidateQueries({ queryKey: keys.review(reviewId) })
      // The seller's own page lists the product with its state, and the decision in its activity.
      void qc.invalidateQueries({ queryKey: keys.allVendorPages })
    },
  })
}

export const useApproveReview = (reviewId: string, version: number | undefined) => useDecide<void>(reviewId, 'approve', version)
export const useRejectReview = (reviewId: string, version: number | undefined) => useDecide<M.RejectBody>(reviewId, 'reject', version)

// The most rows vendor-api sends at once.
const VENDOR_PAGE_SIZE = 100

// The vendor list shows every match at once (and exports it), so every page is fetched.
async function fetchVendors(api: Api<ApiPaths>, { q, ...filters }: VendorFilters): Promise<M.VendorPage> {
  const query = { ...filters, status: filters.status ?? ('all' as const), q: q && Array.from(q).slice(0, 100).join(''), limit: VENDOR_PAGE_SIZE }
  const pages = []
  let offset = 0
  let total: number
  do {
    const page = await api.call((c) => c.GET('/v1/admin/vendors', { params: { query: { ...query, offset } } }))
    pages.push(page)
    total = page.items.length === 0 ? 0 : page.total
    offset += VENDOR_PAGE_SIZE
  } while (offset < total)
  return toVendorPage(pages)
}

export function useVendors(filters: VendorFilters) {
  const { api } = useRuntime()
  return useQuery({ queryKey: keys.vendors(filters), queryFn: () => fetchVendors(api, filters), placeholderData: keepPreviousData })
}

// The counts by tab alone (the dashboard): one row is enough to get them.
export function useVendorCounts() {
  const { api } = useRuntime()
  return useQuery({ queryKey: keys.vendorCounts, queryFn: async () => (await api.call((c) => c.GET('/v1/admin/vendors', { params: { query: { status: 'all', limit: 1 } } }))).counts })
}

async function fetchVendorProducts(api: Api<ApiPaths>, id: string) {
  const products = []
  let offset = 0
  let total: number
  do {
    const page = await api.call((c) => c.GET('/v1/admin/vendors/{vendor_id}/products', { params: { path: { vendor_id: id }, query: { limit: VENDOR_PAGE_SIZE, offset } } }))
    products.push(...page.items)
    total = page.items.length === 0 ? 0 : page.total
    offset += VENDOR_PAGE_SIZE
  } while (offset < total)
  return products
}

export function useVendor(id: string) {
  const { api } = useRuntime()
  return useQuery({
    queryKey: keys.vendor(id),
    queryFn: async () => {
      const path = { params: { path: { vendor_id: id } } }
      const [vendor, store, products] = await Promise.all([
        api.call((c) => c.GET('/v1/admin/vendors/{vendor_id}', path)),
        api.call((c) => c.GET('/v1/admin/vendors/{vendor_id}/store-details', path)),
        fetchVendorProducts(api, id),
      ])
      return toVendorDetail(vendor, store, products)
    },
  })
}

type VendorAction =
  | { action: 'approve'; body: { commission_bps: number; agreement_ref: string; own_work_confirmed?: boolean } }
  | { action: 'reject'; body: { reason: string } }
  | { action: 'request-info'; body: { message: string } }
  | { action: 'suspend'; body: { reason: string } }
  | { action: 'reactivate' }

// Each names the status the screen showed, or is one vendor-api allows from that status only, so two
// admins acting on one vendor get a 409 instead of one silently undoing the other.
export function useVendorAction(id: string) {
  const { api } = useRuntime()
  const invalidate = useInvalidateAfterDecision()
  const qc = useQueryClient()
  // The answer has no store details or products, so the vendor is read again.
  const refetch = () => {
    invalidate()
    return qc.invalidateQueries({ queryKey: keys.vendor(id) })
  }
  return useMutation({
    mutationFn: async (a: VendorAction) => {
      const path = { params: { path: { vendor_id: id } } }
      switch (a.action) {
        case 'approve':
          return toSummary(await api.call((c) => c.POST('/v1/admin/vendors/{vendor_id}/approve', { ...path, body: { ...a.body, expected_status: 'pending' } })))
        case 'reactivate':
          return toSummary(await api.call((c) => c.POST('/v1/admin/vendors/{vendor_id}/approve', { ...path, body: { expected_status: 'suspended' } })))
        case 'reject':
          return toSummary(await api.call((c) => c.POST('/v1/admin/vendors/{vendor_id}/reject', { ...path, body: a.body })))
        case 'request-info':
          return toSummary(await api.call((c) => c.POST('/v1/admin/vendors/{vendor_id}/request-info', { ...path, body: a.body })))
        case 'suspend':
          return toSummary(await api.call((c) => c.POST('/v1/admin/vendors/{vendor_id}/suspend', { ...path, body: a.body })))
      }
    },
    onSuccess: refetch,
    onError: (error) => {
      if (!(error instanceof ApiError)) return
      // A link added since the page was read: read it again, so that the tick it now needs is shown.
      if ('own_work_confirmed' in error.fields) return refetch()
      // A rate refused by rules changed since the page was read (#351): read the rules again.
      if ('commission_bps' in error.fields) return refetch()
      if (error.code === 'invalid_status_transition') void refetch()
    },
  })
}

export type CommissionAction = { step: 'approve'; proposed_bps: number } | { step: 'send-back'; body: { note: string } } | { step: 'set'; body: { commission_bps: number; note?: string } }

// Codes that mean the vendor is not what the card shows (another proposal, none waiting, or the
// application rejected meanwhile): read it again.
const STALE_COMMISSION = new Set(['commission_changed', 'no_proposal', 'vendor_not_eligible'])

// Approve a brand's proposed rate (the one the card shows), send it back with a note, or set the rate
// directly. vendor-api answers with the brand's commission, which goes into the vendor the page holds;
// the vendor is read again too, because its history gained an entry.
export function useCommissionAction(id: string) {
  const { api } = useRuntime()
  const invalidate = useInvalidateAfterDecision()
  const qc = useQueryClient()
  const refetchVendor = () => qc.invalidateQueries({ queryKey: keys.vendor(id) })
  return useMutation({
    mutationFn: async (a: CommissionAction) => {
      const path = { params: { path: { vendor_id: id } } }
      switch (a.step) {
        case 'approve':
          return toCommission(await api.call((c) => c.POST('/v1/admin/vendors/{vendor_id}/commission/approve', { ...path, body: { proposed_bps: a.proposed_bps } })))
        case 'send-back':
          return toCommission(await api.call((c) => c.POST('/v1/admin/vendors/{vendor_id}/commission/send-back', { ...path, body: a.body })))
        case 'set':
          return toCommission(await api.call((c) => c.POST('/v1/admin/vendors/{vendor_id}/commission/set', { ...path, body: a.body })))
      }
    },
    onSuccess: (commission) => {
      qc.setQueryData<M.VendorDetail>(keys.vendor(id), (vendor) => vendor && withCommission(vendor, commission))
      void refetchVendor()
      invalidate()
    },
    onError: (error) => {
      // A rate field refused: the rules may have changed since the page was read (#351).
      if (error instanceof ApiError && (STALE_COMMISSION.has(error.code) || 'proposed_bps' in error.fields || 'commission_bps' in error.fields)) {
        void refetchVendor()
        invalidate()
      }
    },
  })
}

// Approve several of one vendor's waiting products at once, each with the version the reviewer saw,
// a request of at most 100 after another. The answer lists what was approved and what was not; both
// change the vendor and the product pages.
export function useApproveProducts(vendorId: string) {
  const { api } = useRuntime()
  const invalidate = useInvalidateAfterDecision()
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ products }: M.ApproveProductsBody) => approveInBatches(products, (reviews) => api.call((c) => c.POST('/v1/admin/reviews/bulk-approve', { body: { reviews } }))),
    onSuccess: () => {
      invalidate()
      void qc.invalidateQueries({ queryKey: keys.vendor(vendorId) })
      // Any review page that is open shows the new state.
      void qc.invalidateQueries({ queryKey: keys.allReviews })
    },
  })
}

// The outbox a page at a time, newest first with the failed ones on top, joined into one list as
// "Show more" loads the next. `state` is the tab; `counts` describe the whole outbox. Every loaded
// page is read again every 30 s.
export function useOutbox(state?: M.OutboxStatus) {
  const { api } = useRuntime()
  return useInfiniteQuery({
    queryKey: keys.outbox(state),
    initialPageParam: 0,
    queryFn: async ({ pageParam }) => toOutboxSlice(await api.call((c) => c.GET('/v1/admin/outbox', { params: { query: { state, limit: OUTBOX_PAGE_SIZE, offset: pageParam } } }))),
    getNextPageParam: nextOffset,
    select: (data) => joinOutbox(data.pages),
    placeholderData: keepPreviousData,
    refetchInterval: 30_000,
  })
}

const noSuchEvent = () => new ApiError(404, 'outbox_event_not_found', 'Outbox event not found')

// The opened event, with its body and history. It is read on its own, so it stays open when it
// leaves the tab or the pages on screen, and a link to any event works.
export function useOutboxEvent(id: string | null) {
  const { api } = useRuntime()
  const possible = id !== null && isEventId(id)
  const query = useQuery({
    queryKey: keys.outboxEvent(id ?? ''),
    enabled: possible,
    refetchInterval: 30_000,
    queryFn: async () => {
      const wire = await api.call((c) => c.GET('/v1/admin/outbox/{event_id}', { params: { path: { event_id: id! } } }))
      // Another route can answer a word that is not an id (`stats`): that is not an event.
      if (wire.id?.toLowerCase() !== id!.toLowerCase()) throw noSuchEvent()
      return toOutboxDetail(wire)
    },
  })
  // 422 is the server saying the id is not one.
  const missing = (id !== null && !possible) || (query.error instanceof ApiError && (query.error.status === 404 || query.error.status === 422))
  return { data: query.data, error: query.error, missing, isFetching: query.isFetching, refetch: query.refetch }
}

// Both retries read the outbox and the figures again however they end: a refusal means the event
// moved on (delivered, or being sent right now).
function useOutboxMutation<Variables, Result>(send: (api: Api<ApiPaths>, variables: Variables) => Promise<Result>, { waitForList = false } = {}) {
  const { api } = useRuntime()
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (variables: Variables) => send(api, variables),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: keys.summary })
      const reread = qc.invalidateQueries({ queryKey: keys.allOutbox })
      return waitForList ? reread : undefined
    },
  })
}

export const useRetryEvent = () => useOutboxMutation((api, id: string) => api.call((c) => c.POST('/v1/admin/outbox/{event_id}/retry', { params: { path: { event_id: id } } })))

// Pending until the list is read again, so the button does not offer the old number of failures.
export const useRetryFailed = () => useOutboxMutation((api, _none: void) => api.call((c) => c.POST('/v1/admin/outbox/retry-dead')), { waitForList: true })

export const ORDER_PAGE_SIZE = 25

// Every vendor's orders, newest first, a page at a time. By offset, so an order placed meanwhile can
// move one to the next page: it is listed once.
export function useOrders(status?: M.OrderStatus) {
  const { api } = useRuntime()
  return useInfiniteQuery({
    queryKey: keys.orders(status),
    initialPageParam: 0,
    queryFn: ({ pageParam }) => api.call((c) => c.GET('/v1/admin/orders', { params: { query: { status, limit: ORDER_PAGE_SIZE, offset: pageParam } } })),
    getNextPageParam: (page) => (page.items.length > 0 && page.offset + page.items.length < page.total ? page.offset + page.limit : undefined),
    select: (data) => ({
      items: [...new Map(data.pages.flatMap((page) => page.items).map((order) => [order.id, order])).values()],
      total: data.pages.at(-1)!.total,
    }),
  })
}

// `waiting`: an action was taken that the copy does not show yet, so the order is read again shortly.
export function useOrder(id: string, waiting: (order: M.Order) => boolean = () => false) {
  const { api } = useRuntime()
  const qc = useQueryClient()
  return useQuery({
    queryKey: keys.order(id),
    queryFn: async () => {
      const order = await api.call((c) => c.GET('/v1/admin/orders/{order_id}', { params: { path: { order_id: id } } }))
      const before = qc.getQueryData<M.Order>(keys.order(id))
      // The copy has moved on (Core's event arrived): its history and the lists are read again.
      if (before && (before.version !== order.version || before.payment_status !== order.payment_status)) {
        void qc.invalidateQueries({ queryKey: [...keys.order(id), 'history'] })
        void qc.invalidateQueries({ queryKey: keys.allOrders })
      }
      return order
    },
    refetchInterval: (query) => (query.state.data && waiting(query.state.data) ? 5_000 : false),
  })
}

export function useOrderHistory(id: string) {
  const { api } = useRuntime()
  return useQuery({
    queryKey: [...keys.order(id), 'history'] as const,
    queryFn: async () => (await api.call((c) => c.GET('/v1/admin/orders/{order_id}/events', { params: { path: { order_id: id } } }))).events,
  })
}

export type OrderAction =
  | { action: 'deliver'; body: { note?: string } }
  | { action: 'cancel'; body: { reason: string } }
  | { action: 'delivery'; body: { courier_name: string; tracking_ref: string } }
  // One key per record or refund meant: sent again with it, it is taken once.
  | { action: 'payment-collected'; body: { amount_paise: number; reference: string }; key: string }
  | { action: 'refund'; body: { amount_paise: number; reason: string }; key: string }

// Answers what Core says the order is now; a refund Core has only accepted says nothing (null).
export function useOrderAction(id: string) {
  const { api } = useRuntime()
  const qc = useQueryClient()
  const reread = () => {
    void qc.invalidateQueries({ queryKey: keys.allOrders })
    return qc.invalidateQueries({ queryKey: keys.order(id) })
  }
  return useMutation({
    mutationFn: async (a: OrderAction): Promise<M.OrderState | null> => {
      const path = { path: { order_id: id } }
      switch (a.action) {
        case 'deliver':
          return api.call((c) => c.POST('/v1/admin/orders/{order_id}/deliver', { params: path, body: a.body }))
        case 'cancel':
          return api.call((c) => c.POST('/v1/admin/orders/{order_id}/cancel', { params: path, body: a.body }))
        case 'delivery':
          return api.call((c) => c.POST('/v1/admin/orders/{order_id}/delivery', { params: path, body: a.body }))
        case 'payment-collected':
          return api.call((c) => c.POST('/v1/admin/orders/{order_id}/payment-collected', { params: { ...path, header: { 'Idempotency-Key': a.key } }, body: a.body }))
        case 'refund':
          return (await api.call((c) => c.POST('/v1/admin/orders/{order_id}/refund', { params: { ...path, header: { 'Idempotency-Key': a.key } }, body: a.body }))).order
      }
    },
    // The page shows what is on record before a dialog closes.
    onSuccess: reread,
    // Refused or unanswered: the order may not be what the page shows.
    onError: () => void reread(),
  })
}
