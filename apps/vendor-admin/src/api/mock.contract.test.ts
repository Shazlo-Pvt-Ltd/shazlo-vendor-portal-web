// @vitest-environment node
import { parseYaml } from '@redocly/openapi-core'
import Ajv2020 from 'ajv/dist/2020'
import addFormats from 'ajv-formats'
import { createMockVendorApi, createVendorApiHandlers, mockModuleToken, type MockVendorApi, VENDOR_IDS, ADMIN_IDS, PRODUCT_IDS, brandReviewId, eventId, productReviewId, ORDER_IDS } from '@shazlo/mock-vendor-api'
import { getResponse, http, HttpResponse, type RequestHandler } from 'msw'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// Every answer packages/mock-vendor-api gives must be what the specs document, or a screen works on
// the mock and breaks on the real service. Two documents; the first that has an operation wins:
//   1. openapi/proposed.yaml: what vendor-api still has to build (#294 to #298 add theirs here)
//   2. services/vendor-api/openapi.admin.json: the routes vendor-api serves under /v1/admin
// The scenario below calls every mock route with success and the main refusals. A route that
// proposed.yaml documents but the mock does not answer, or answers unlike the proposal, fails.

type Operation = { responses?: Record<string, { content?: Record<string, { schema?: unknown }> }> }
type Doc = { paths: Record<string, Record<string, Operation>> }
type Name = 'proposed.yaml' | 'openapi.admin.json'
type Info = { method: string; path: string }

const read = (relative: string) => readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8')
const REAL_REF = '../../../services/vendor-api/openapi.admin.json#'
// vendor-api answers with its response models' fields and nothing else (FastAPI drops the rest), but
// its spec leaves every object open. The routes it serves are checked against a closed copy, so a field
// only the mock sends fails: a screen reading it would work on the mock and break on the real service.
// A map (`additionalProperties` set) keeps its own rule. proposed.yaml builds on the open schemas, so
// an `x-extends` (the real schema plus new fields) still validates.
const OPEN_REAL = 'openapi.admin.open.json'
function closed<T>(schema: T): T {
  if (Array.isArray(schema)) return schema.map(closed) as T
  if (!schema || typeof schema !== 'object') return schema
  const copy = Object.fromEntries(Object.entries(schema).map(([key, value]) => [key, closed(value)]))
  if ('properties' in copy && !('additionalProperties' in copy)) copy.additionalProperties = false
  return copy as T
}
const real = JSON.parse(read('../../../../services/vendor-api/openapi.admin.json')) as Doc
const docs: Record<Name, Doc> = {
  'proposed.yaml': parseYaml(read('../../openapi/proposed.yaml').split(REAL_REF).join(`${OPEN_REAL}#`)) as Doc,
  'openapi.admin.json': closed(real),
}
const ORDER: Name[] = ['proposed.yaml', 'openapi.admin.json']

const ajv = new Ajv2020({ strict: false, allErrors: true })
addFormats(ajv)
// A well-formed vendor id that no seed vendor has: the real service answers 404 for it (422 for a non-UUID).
const UNKNOWN_VENDOR = '5a2e0000-0000-4000-8000-00000000ffff'
for (const name of ORDER) ajv.addSchema({ ...docs[name], $id: name })
ajv.addSchema({ ...real, $id: OPEN_REAL })

const METHODS = ['get', 'put', 'post', 'delete', 'patch']
const templateRegex = (template: string) => new RegExp(`^${template.replace(/\{[^}]+\}/g, '[^/]+')}$`)
const pointer = (...parts: string[]) => parts.map((p) => p.replace(/~/g, '~0').replace(/\//g, '~1')).join('/')

/** The document and path template that describe a request, or null when none does. */
function operation(method: string, path: string): { doc: Name; template: string } | null {
  for (const doc of ORDER) {
    for (const [template, item] of Object.entries(docs[doc].paths)) {
      if (templateRegex(template).test(path) && item[method]) return { doc, template }
    }
  }
  return null
}

interface Exchange {
  method: string
  path: string
  status: number
  contentType: string
  body: unknown
  requestId: string | null
}

// vendor-api's error envelope is {error: {code, message, request_id, details?}}. The real spec leaves
// it out (FastAPI documents only its own 422), so it is checked here, request id in both places.
function envelopeProblems(x: Exchange): string[] {
  const error = (x.body as { error?: Record<string, unknown> } | null)?.error
  const out: string[] = []
  if (!error || typeof error.code !== 'string' || typeof error.message !== 'string' || typeof error.request_id !== 'string') out.push(`${x.method.toUpperCase()} ${x.path} ${x.status}: not an {error: {code, message, request_id}} envelope`)
  else if (!x.requestId || x.requestId !== error.request_id) out.push('X-Request-Id must be sent and equal error.request_id')
  if (error?.details !== undefined && !Array.isArray(error.details)) out.push('error.details must be a list')
  return out
}

function problems(x: Exchange): string[] {
  if (x.status >= 400) return envelopeProblems(x)
  const op = operation(x.method, x.path)
  if (!op) return [`no documented operation for ${x.method.toUpperCase()} ${x.path}`]
  const documented = docs[op.doc].paths[op.template]![x.method]!.responses?.[String(x.status)]
  if (!documented) return [`status ${x.status} is not documented in ${op.doc} for ${x.method.toUpperCase()} ${op.template}`]
  const type = x.contentType.split(';')[0]!.trim()
  if (!documented.content?.[type]) return [`content type ${type || '(none)'} is not documented for ${x.method.toUpperCase()} ${op.template} ${x.status}`]
  const ref = `${op.doc}#/${pointer('paths', op.template, x.method, 'responses', String(x.status), 'content', type, 'schema')}`
  const validate = ajv.getSchema(ref)
  if (!validate) return [`no schema at ${ref}`]
  return validate(x.body) ? [] : [`${x.method.toUpperCase()} ${x.path} ${x.status} (${op.doc}): ${ajv.errorsText(validate.errors)}`]
}

// A mock route (`*/v1/admin/vendors/:id/commission/:step`) answers a spec path
// (`/v1/admin/vendors/{vendor_id}/commission/approve`) when the segments agree, a parameter on either
// side standing for any one segment.
function matchesRoute(route: string, template: string): boolean {
  const a = route.replace(/^\*/, '').split('/')
  const b = template.split('/')
  return a.length === b.length && a.every((seg, i) => seg.startsWith(':') || b[i]!.startsWith('{') || seg === b[i])
}

const infoOf = (handlers: RequestHandler[]) => handlers.map((h) => (h as unknown as { info: Info }).info)

/** Calls the handlers directly (no server, no network) and records every exchange. `first` answers before the mock. */
function harness(db: MockVendorApi, first: RequestHandler[] = []) {
  const handlers: RequestHandler[] = [...first, ...createVendorApiHandlers(() => db)]
  const exchanges: Exchange[] = []
  const token = mockModuleToken({ id: ADMIN_IDS.priya, name: 'Priya Mehta' }, Math.floor(db.now().getTime() / 1000) + 300)
  async function send(method: string, path: string, options: { body?: unknown; auth?: boolean; headers?: Record<string, string> } = {}) {
    const headers = new Headers(options.headers)
    if (options.auth !== false) headers.set('Authorization', `Bearer ${token}`)
    if (options.body !== undefined) headers.set('Content-Type', 'application/json')
    const request = new Request(`https://api.test${path}`, { method: method.toUpperCase(), headers, body: options.body !== undefined ? JSON.stringify(options.body) : undefined })
    const response = await getResponse(handlers, request)
    if (!response) throw new Error(`no mock answers ${method.toUpperCase()} ${path}`)
    const contentType = response.headers.get('Content-Type') ?? ''
    const text = await response.text()
    const body: unknown = text === '' ? null : contentType.includes('json') ? JSON.parse(text) : text
    exchanges.push({ method, path: path.split('?')[0]!, status: response.status, contentType, body, requestId: response.headers.get('X-Request-Id') })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { status: response.status, body: body as any }
  }
  return { send, exchanges, handlers }
}

/** Mock routes that no successful exchange reached. */
function unexercised(exchanges: Exchange[], handlers: RequestHandler[]): string[] {
  const successes = exchanges.filter((x) => x.status < 300)
  return infoOf(handlers)
    .filter((info) => {
      const pattern = new RegExp(`^${String(info.path).replace(/^\*/, '').replace(/:[a-z_]+/g, '[^/]+')}$`)
      return !successes.some((x) => x.method.toUpperCase() === String(info.method) && pattern.test(x.path))
    })
    .map((info) => `${String(info.method)} ${String(info.path)}`)
}

/** Calls every mock route with success and the main refusals, through `drift` first when given. */
async function scenario(drift: (db: MockVendorApi) => RequestHandler[] = () => []) {
  const db = createMockVendorApi({ now: () => new Date('2026-11-21T10:00:00Z') })
  const { send, exchanges, handlers } = harness(db, drift(db))
  const ok = (status: number) => expect(status).toBeLessThan(300)

  // Signed out.
  for (const path of ['/v1/admin/queue', '/v1/admin/summary', '/v1/admin/vendors']) expect((await send('get', path, { auth: false })).status).toBe(401)

  // The real /v1/admin routes.
  ok((await send('get', '/v1/admin/summary')).status)
  ok((await send('get', '/v1/admin/module-summary')).status)
  ok((await send('get', '/v1/admin/queue?limit=5&kind=product&sort=newest')).status)
  expect((await send('get', '/v1/admin/queue?limit=0')).status).toBe(422)
  const review = await send('get', `/v1/admin/reviews/${productReviewId(PRODUCT_IDS.handloom)}`)
  ok(review.status)
  ok((await send('get', `/v1/admin/reviews/${brandReviewId(VENDOR_IDS.nila)}`)).status)
  expect((await send('get', '/v1/admin/reviews/rev_nope')).status).toBe(404)
  ok((await send('get', `/v1/admin/vendors/${VENDOR_IDS.kaaya}/store-details`)).status)
  expect((await send('get', `/v1/admin/vendors/${UNKNOWN_VENDOR}/store-details`)).status).toBe(404)
  // A saved table, a saved photo, a group with nothing saved, and the refusals.
  for (const group of ['dresses', 'tops', 'bottoms']) ok((await send('get', `/v1/admin/vendors/${VENDOR_IDS.kalki}/size-charts/${group}`)).status)
  expect((await send('get', `/v1/admin/vendors/${VENDOR_IDS.kalki}/size-charts/hats`)).status).toBe(404)
  expect((await send('get', `/v1/admin/vendors/${UNKNOWN_VENDOR}/size-charts/tops`)).status).toBe(404)
  expect((await send('post', `/v1/admin/reviews/${productReviewId(PRODUCT_IDS.handloom)}/approve`, { body: { version: 99 } })).status).toBe(409)
  expect((await send('post', `/v1/admin/reviews/${productReviewId(PRODUCT_IDS.handloom)}/reject`, { body: { version: 1 } })).status).toBe(422)
  ok((await send('post', `/v1/admin/reviews/${productReviewId(PRODUCT_IDS.handloom)}/approve`, { body: { version: review.body.version } })).status)
  expect((await send('post', `/v1/admin/reviews/${productReviewId(PRODUCT_IDS.handloom)}/approve`, { body: { version: review.body.version } })).status).toBe(409)
  const dabu = await send('get', `/v1/admin/reviews/${productReviewId(PRODUCT_IDS.dabuSkirt)}`)
  ok((await send('post', `/v1/admin/reviews/${productReviewId(PRODUCT_IDS.dabuSkirt)}/reject`, { body: { version: dabu.body.version, reason: 'The photos are too dark to judge the fabric.', reason_code: 'photos' } })).status)
  ok((await send('post', `/v1/admin/vendors/${VENDOR_IDS.nila}/commission/set`, { body: { commission_bps: 1500 } })).status)
  expect((await send('post', `/v1/admin/vendors/${VENDOR_IDS.nila}/commission/set`, { body: { commission_bps: 9999 } })).status).toBe(422)
  expect((await send('post', `/v1/admin/vendors/${VENDOR_IDS.nila}/commission/approve`, { body: { proposed_bps: 1500 } })).status).toBe(409)
  expect((await send('post', `/v1/admin/vendors/${VENDOR_IDS.nila}/commission/send-back`, { body: { note: 'Too short' } })).status).toBe(409)
  expect((await send('post', `/v1/admin/vendors/${UNKNOWN_VENDOR}/commission/set`, { body: { commission_bps: 1000 } })).status).toBe(404)

  // The outbox: the list and its filters, one event, and the two retries.
  ok((await send('get', '/v1/admin/outbox?state=failed&limit=100&offset=0')).status)
  ok((await send('get', `/v1/admin/outbox?status=sent&aggregate_type=product&vendor_id=${VENDOR_IDS.kalki}`)).status)
  for (const query of ['state=dead', 'status=failed', 'limit=101', 'offset=-1']) expect((await send('get', `/v1/admin/outbox?${query}`)).status).toBe(422)
  const failed = db.outbox.find((e) => e.status === 'dead')!
  ok((await send('get', `/v1/admin/outbox/${failed.id}`)).status)
  expect((await send('get', '/v1/admin/outbox/nope')).status).toBe(404)
  ok((await send('post', `/v1/admin/outbox/${failed.id}/retry`)).status)
  ok((await send('post', `/v1/admin/outbox/${failed.id}/retry`)).status) // waiting now: brought forward
  const delivered = db.outbox.find((e) => e.status === 'sent')!
  expect((await send('post', `/v1/admin/outbox/${delivered.id}/retry`)).status).toBe(409)
  expect((await send('post', '/v1/admin/outbox/nope/retry')).status).toBe(404)
  ok((await send('post', '/v1/admin/outbox/retry-dead')).status)

  // The vendor list, page and actions.
  ok((await send('get', '/v1/admin/vendors?status=approved&sort=products')).status)
  ok((await send('get', '/v1/admin/vendors')).status)
  expect((await send('get', '/v1/admin/vendors?limit=101')).status).toBe(422)
  ok((await send('get', `/v1/admin/vendors/${VENDOR_IDS.kaaya}`)).status)
  ok((await send('get', `/v1/admin/vendors/${VENDOR_IDS.kalki}/products`)).status)
  expect((await send('get', `/v1/admin/vendors/${UNKNOWN_VENDOR}`)).status).toBe(404)
  expect((await send('get', `/v1/admin/vendors/${UNKNOWN_VENDOR}/products`)).status).toBe(404)
  expect((await send('post', `/v1/admin/vendors/${VENDOR_IDS.kaaya}/approve`, { body: { commission_bps: 9999 } })).status).toBe(422)
  expect((await send('post', `/v1/admin/vendors/${VENDOR_IDS.rann}/reject`, { body: { reason: ' ' } })).status).toBe(422)
  expect((await send('post', `/v1/admin/vendors/${VENDOR_IDS.nila}/reject`, { body: { reason: 'Not an open application, so this is refused.' } })).status).toBe(409)
  ok((await send('post', `/v1/admin/vendors/${VENDOR_IDS.kaaya}/request-info`, { body: { message: 'Please send your GST certificate.' } })).status)
  ok((await send('post', `/v1/admin/vendors/${VENDOR_IDS.rann}/reject`, { body: { reason: 'The brand does not meet the quality bar.' } })).status)
  ok((await send('post', `/v1/admin/vendors/${VENDOR_IDS.kaaya}/approve`, { body: { commission_bps: 1200, agreement_ref: 'AGR-1', expected_status: 'pending', own_work_confirmed: true } })).status)
  ok((await send('post', `/v1/admin/vendors/${VENDOR_IDS.kalki}/suspend`, { body: { reason: 'Repeated counterfeit complaints.' } })).status)
  ok((await send('post', `/v1/admin/vendors/${VENDOR_IDS.kalki}/approve`, { body: { expected_status: 'suspended' } })).status)
  expect((await send('post', `/v1/admin/vendors/${VENDOR_IDS.kalki}/archive`, { body: {} })).status).toBe(404)

  // Several products at once: one approved, one already decided, and a request refused.
  const waiting = db.products.find((p) => p.vendorId === VENDOR_IDS.nila && p.status === 'pending_review')
  expect(waiting, 'the seed keeps a waiting product for Nila Handloom').toBeDefined()
  const reviews = [{ review_id: productReviewId(waiting!.id), version: waiting!.resubmission + 1 }, { review_id: productReviewId(PRODUCT_IDS.handloom), version: 1 }]
  ok((await send('post', '/v1/admin/reviews/bulk-approve', { body: { reviews } })).status)
  expect((await send('post', '/v1/admin/reviews/bulk-approve', { body: { reviews: [] } })).status).toBe(422)

  // A second page of the queue, and a bad cursor.
  const first = await send('get', '/v1/admin/queue?limit=2')
  ok((await send('get', `/v1/admin/queue?limit=2&after=${first.body.next_after}`)).status)
  expect((await send('get', '/v1/admin/queue?after=nonsense')).status).toBe(422)

  // Orders (#460): the list, one order with its history, and each action, taken and refused.
  const order = (id: string) => `/v1/admin/orders/${id}`
  const unknownOrder = '0a0d0000-0000-4000-8000-00000000ffff'
  ok((await send('get', '/v1/admin/orders')).status)
  ok((await send('get', '/v1/admin/orders?status=placed&limit=1&offset=1')).status)
  expect((await send('get', '/v1/admin/orders?limit=101')).status).toBe(422)
  expect((await send('get', '/v1/admin/orders?status=lost')).status).toBe(422)
  ok((await send('get', order(ORDER_IDS.shipped))).status)
  ok((await send('get', `${order(ORDER_IDS.shipped)}/events`)).status)
  expect((await send('get', order(unknownOrder))).status).toBe(404)
  expect((await send('get', order('nonsense'))).status).toBe(422)
  ok((await send('post', `${order(ORDER_IDS.confirmed)}/delivery`, { body: { courier_name: 'Bluedart', tracking_ref: 'BD-1' } })).status)
  ok((await send('post', `${order(ORDER_IDS.confirmed)}/cancel`, { body: { reason: 'Out of stock.' } })).status)
  expect((await send('post', `${order(ORDER_IDS.shipped)}/cancel`, { body: { reason: 'Too late to cancel.' } })).status).toBe(409)
  ok((await send('post', `${order(ORDER_IDS.shipped)}/deliver`, { body: {} })).status)
  const key = (n: number) => ({ 'Idempotency-Key': `6b0f0000-0000-4000-8000-${String(n).padStart(12, '0')}` })
  const collected = { amount_paise: 105_000, reference: 'UTR 1' }
  expect((await send('post', `${order(ORDER_IDS.shipped)}/payment-collected`, { body: collected })).status).toBe(422)
  expect((await send('post', `${order(ORDER_IDS.shipped)}/payment-collected`, { body: { ...collected, amount_paise: 1 }, headers: key(9) })).status).toBe(422)
  ok((await send('post', `${order(ORDER_IDS.shipped)}/payment-collected`, { body: collected, headers: key(9) })).status)
  expect((await send('post', `${order(ORDER_IDS.shipped)}/payment-collected`, { body: collected, headers: key(8) })).status).toBe(409)
  ok((await send('get', order(ORDER_IDS.shipped))).status)
  const refund = { amount_paise: 50_000, reason: 'Arrived damaged.' }
  expect((await send('post', `${order(ORDER_IDS.paid)}/refund`, { body: refund })).status).toBe(422)
  expect((await send('post', `${order(ORDER_IDS.paid)}/refund`, { body: { ...refund, amount_paise: 105_001 }, headers: key(1) })).status).toBe(422)
  ok((await send('post', `${order(ORDER_IDS.paid)}/refund`, { body: refund, headers: key(1) })).status)
  expect((await send('post', `${order(ORDER_IDS.paid)}/refund`, { body: refund, headers: key(2) })).status).toBe(409)
  ok((await send('get', order(ORDER_IDS.paid))).status)
  return { exchanges, handlers }
}

describe('the mock vendor-api against the contract', () => {
  it('answers every route as the specs say', async () => {
    const { exchanges, handlers } = await scenario()
    expect(exchanges.flatMap(problems)).toEqual([])
    expect(unexercised(exchanges, handlers)).toEqual([])
  })

  // The same scenario against a mock changed the way it could drift from the specs. Each change on its
  // own must fail the test above, so a mock edit that breaks the contract cannot pass CI.
  describe('fails when the mock drifts', () => {
    type Answer = { status: number; body: any; headers: Headers } // eslint-disable-line @typescript-eslint/no-explicit-any
    // The mock's own answer to a route, changed: a stand-in for an edit to packages/mock-vendor-api.
    const changed = (method: 'get' | 'post', route: string, change: (answer: Answer) => void) => (db: MockVendorApi) => [
      (method === 'get' ? http.get : http.post)(route, async ({ request }) => {
        const real = (await getResponse(createVendorApiHandlers(() => db), request.clone()))!
        const text = await real.text()
        const answer: Answer = { status: real.status, body: text === '' ? null : JSON.parse(text), headers: new Headers(real.headers) }
        change(answer)
        return new HttpResponse(answer.body === null ? null : JSON.stringify(answer.body), { status: answer.status, headers: answer.headers })
      }),
    ]
    const onSuccess = (change: (answer: Answer) => void) => (answer: Answer) => answer.status < 300 && change(answer)

    it.each([
      {
        what: 'a real route sends a field of the wrong type',
        drift: changed('get', '*/v1/admin/queue', onSuccess((a) => (a.body.total = String(a.body.total)))),
        found: 'GET /v1/admin/queue 200 (openapi.admin.json): data/total must be integer',
      },
      {
        what: 'a real route sends a field its spec does not have, in a list item',
        drift: changed('get', '*/v1/admin/queue', onSuccess((a) => (a.body.items[0].mock_only = 'x'))),
        found: 'GET /v1/admin/queue 200 (openapi.admin.json): data/items/0 must NOT have additional properties',
      },
      {
        what: 'a real route sends a field its spec does not have, at the top',
        drift: changed('get', '*/v1/admin/vendors/:id/store-details', onSuccess((a) => (a.body.mock_only = 1))),
        found: '(openapi.admin.json): data must NOT have additional properties',
      },
      {
        what: 'a real route leaves out a required field',
        drift: changed('get', '*/v1/admin/vendors/:id/store-details', onSuccess((a) => delete a.body.complete)),
        found: "(openapi.admin.json): data must have required property 'complete'",
      },
      {
        what: 'a real route answers with a status its spec does not have',
        drift: changed('post', '*/v1/admin/reviews/:id/approve', onSuccess((a) => (a.status = 201))),
        found: 'status 201 is not documented in openapi.admin.json for POST /v1/admin/reviews/{review_id}/approve',
      },
      {
        what: 'a real route answers in another content type',
        drift: changed('get', '*/v1/admin/module-summary', (a) => a.headers.set('Content-Type', 'text/plain')),
        found: 'content type text/plain is not documented for GET /v1/admin/module-summary 200',
      },
      {
        what: 'the outbox list sends a field its spec does not have',
        drift: changed('get', '*/v1/admin/outbox', onSuccess((a) => (a.body.items[0].mock_only = true))),
        found: 'GET /v1/admin/outbox 200 (openapi.admin.json): data/items/0 must NOT have additional properties',
      },
      {
        what: 'an error is not vendor-api’s envelope',
        drift: changed('get', '*/v1/admin/reviews/:id', (a) => a.status === 404 && (a.body = { detail: 'Not Found' })),
        found: 'GET /v1/admin/reviews/rev_nope 404: not an {error: {code, message, request_id}} envelope',
      },
      {
        what: 'an error comes without its request id header',
        drift: changed('get', '*/v1/admin/reviews/:id', (a) => a.status === 404 && a.headers.delete('X-Request-Id')),
        found: 'X-Request-Id must be sent and equal error.request_id',
      },
    ])('$what', async ({ drift, found }) => {
      const { exchanges } = await scenario(drift)
      expect(exchanges.flatMap(problems)).toContainEqual(expect.stringContaining(found))
    })

    it('a route the mock adds that no spec documents', async () => {
      const extra = http.get('*/v1/admin/brands', () => HttpResponse.json({ items: [] }))
      const { exchanges, handlers } = await scenario(() => [extra])
      // The scenario never calls it, so it is left over; called, it has no documented operation.
      expect(unexercised(exchanges, handlers)).toEqual(['GET */v1/admin/brands'])
      expect(problems({ method: 'get', path: '/v1/admin/brands', status: 200, contentType: 'application/json', body: { items: [] }, requestId: null })).toEqual(['no documented operation for GET /v1/admin/brands'])
    })
  })

  // vendor-api's ids are UUIDs and it answers 422 for anything else (#336), so a mock with readable ids
  // would let a screen work that the real service refuses.
  it('gives every vendor, product, review, actor and event a UUID', async () => {
    const { exchanges } = await scenario()
    const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
    const KEYS = new Set(['id', 'vendor_id', 'product_id', 'review_id', 'subject_id', 'actor_id', 'reviewer_id', 'aggregate_id', 'submitted_by', 'status_changed_by'])
    const bad: string[] = []
    let seen = 0
    const walk = (value: unknown, where: string) => {
      if (Array.isArray(value)) return value.forEach((v) => walk(v, where))
      if (!value || typeof value !== 'object') return
      for (const [key, v] of Object.entries(value)) {
        // The shell's module summary and a recent application decision are named, not numbered by vendor-api.
        const named = key === 'id' && typeof v === 'string' && /^(application|commission)-\d+$/.test(v)
        if (KEYS.has(key) && typeof v === 'string' && !named) {
          seen += 1
          if (!UUID.test(v)) bad.push(`${where}: ${key} = ${v}`)
        }
        walk(v, where)
      }
    }
    for (const x of exchanges) if (x.status < 300) walk(x.body, `${x.method} ${x.path}`)
    expect(seen).toBeGreaterThan(100)
    expect([...new Set(bad)]).toEqual([])
  })

  it('catches an answer that breaks the contract', () => {
    const base = { contentType: 'application/json', requestId: 'req-1' }
    // A field missing, a field of the wrong type, an undocumented status, an envelope that is not vendor-api's.
    expect(problems({ ...base, method: 'get', path: '/v1/admin/queue', status: 200, body: { items: [] } })).not.toEqual([])
    expect(problems({ ...base, method: 'get', path: '/v1/admin/queue', status: 200, body: { items: 'none', total: 'x', limit: 1, offset: 0, counts: {}, vendors: [] } })).not.toEqual([])
    expect(problems({ ...base, method: 'get', path: '/v1/admin/queue', status: 204, body: null })).not.toEqual([])
    expect(problems({ ...base, method: 'get', path: '/v1/admin/queue', status: 401, body: { detail: 'Not authenticated' } })).not.toEqual([])
    expect(problems({ ...base, method: 'get', path: '/v1/admin/queue', status: 401, body: { error: { code: 'unauthorized', message: 'x', request_id: 'other' } } })).not.toEqual([])
    expect(problems({ ...base, method: 'get', path: '/api/v1/admin/vendors', status: 200, body: { items: [] } })).not.toEqual([])
    expect(problems({ ...base, method: 'get', path: '/v1/admin/nothing-here', status: 200, body: {} })).not.toEqual([])
  })

  it('retries the way the server does: back in the queue at once, delivered a little later', async () => {
    let now = new Date('2026-11-21T10:00:00Z')
    const db = createMockVendorApi({ now: () => now })
    const handlers = createVendorApiHandlers(() => db)
    const call = async (method: string, path: string) => {
      const token = mockModuleToken({ id: ADMIN_IDS.priya, name: 'Priya Mehta' }, Math.floor(now.getTime() / 1000) + 300)
      const response = await getResponse(handlers, new Request(`https://api.test${path}`, { method, headers: { Authorization: `Bearer ${token}` } }))
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return (await response!.json()) as any
    }
    const retried = await call('POST', `/v1/admin/outbox/${eventId(1)}/retry`)
    expect([retried.status, retried.attempts, retried.history.at(-1).kind]).toEqual(['pending', 0, 'retry'])
    expect((await call('GET', `/v1/admin/outbox/${eventId(1)}`)).status).toBe('pending')
    now = new Date(now.getTime() + 60_000)
    const after = await call('GET', `/v1/admin/outbox/${eventId(1)}`)
    expect([after.status, after.attempts]).toEqual(['sent', 1])
    // Nothing else moved on its own: a waiting event nobody touched is still waiting.
    expect((await call('GET', `/v1/admin/outbox/${eventId(3)}`)).status).toBe('pending')
  })

  it('documents every proposed operation as a proposal, and the mock answers each one', () => {
    const raw = parseYaml(read('../../openapi/proposed.yaml')) as { components?: { schemas?: Record<string, Record<string, unknown>> } }
    const mocked = infoOf(createVendorApiHandlers(() => createMockVendorApi()))
    for (const [path, item] of Object.entries(docs['proposed.yaml'].paths)) {
      for (const method of METHODS) {
        const op = item[method] as Record<string, unknown> | undefined
        if (!op) continue
        expect({ path, method, proposal: op['x-proposal'] }).toEqual({ path, method, proposal: true })
        const served = mocked.some((info) => String(info.method) === method.toUpperCase() && matchesRoute(String(info.path), path))
        expect({ path, method, mocked: served }).toEqual({ path, method, mocked: true })
      }
    }
    // A schema that extends or replaces a real one names it.
    for (const [name, schema] of Object.entries(raw.components?.schemas ?? {})) {
      if (name.startsWith('Proposed')) expect({ name, names: Boolean(schema['x-extends'] ?? schema['x-replaces']) }).toEqual({ name, names: true })
    }
  })
})
