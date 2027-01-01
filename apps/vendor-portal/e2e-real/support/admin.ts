import { expect, type APIRequestContext } from '@playwright/test'
import { E2E } from './env'

// What an admin does in the Vendors module, through vendor-admin-api with an identity-api token.

let cached: { token: string; until: number } | undefined

async function token(request: APIRequestContext): Promise<string> {
  if (cached !== undefined && cached.until > Date.now()) return cached.token
  const login = (password: string) => request.post(`${E2E.identityUrl}/v1/auth/login`, { data: { email: E2E.adminEmail, password } })
  let answer = await login(E2E.adminPassword)
  if (answer.status() === 401) answer = await login(E2E.adminSeedPassword)
  expect(answer.ok(), `identity-api login answered ${answer.status()}`).toBeTruthy()
  let session = (await answer.json()) as { access_token: string; must_change_password: boolean }
  // A freshly seeded admin must change their password first.
  if (session.must_change_password) {
    const changed = await request.post(`${E2E.identityUrl}/v1/auth/change-password`, {
      headers: { Authorization: `Bearer ${session.access_token}` },
      data: { current_password: E2E.adminSeedPassword, new_password: E2E.adminPassword },
    })
    expect(changed.ok(), `changing the admin's password answered ${changed.status()}`).toBeTruthy()
    session = (await changed.json()) as typeof session
  }
  // vendor-admin-api takes a token meant for it, as the shell hands the Vendors module (ADR 0001).
  const exchanged = await request.post(`${E2E.identityUrl}/v1/auth/token`, {
    headers: { Authorization: `Bearer ${session.access_token}` },
    data: { audience: 'vendor-api' },
  })
  expect(exchanged.ok(), `the token exchange answered ${exchanged.status()}: ${await exchanged.text()}`).toBeTruthy()
  const { access_token } = (await exchanged.json()) as { access_token: string }
  // An exchanged token lasts about 5 minutes.
  cached = { token: access_token, until: Date.now() + 3 * 60_000 }
  return access_token
}

async function admin<T>(request: APIRequestContext, method: 'GET' | 'POST', path: string, data?: unknown): Promise<T> {
  const answer = await request.fetch(`${E2E.vendorAdminApiUrl}/v1/admin${path}`, {
    method,
    headers: { Authorization: `Bearer ${await token(request)}` },
    data,
  })
  expect(answer.ok(), `${method} ${path} answered ${answer.status()}: ${await answer.text()}`).toBeTruthy()
  return (await answer.json()) as T
}

export async function approveVendor(request: APIRequestContext, vendorId: string): Promise<void> {
  await admin(request, 'POST', `/vendors/${vendorId}/approve`, { commission_bps: 1200, agreement_ref: 'e2e', expected_status: 'pending', own_work_confirmed: true })
}

export async function suspendVendor(request: APIRequestContext, vendorId: string): Promise<void> {
  await admin(request, 'POST', `/vendors/${vendorId}/suspend`, { reason: 'E2E: suspended by a test.' })
}

/** The one review of this kind waiting for this vendor, and the version the reviewer saw. */
async function waiting(request: APIRequestContext, vendorId: string, subject: 'brand_profile' | 'product') {
  const page = await admin<{ items: { id: string }[] }>(request, 'GET', `/reviews?vendor_id=${vendorId}&subject=${subject}`)
  expect(page.items, `one ${subject} review is waiting`).toHaveLength(1)
  const id = page.items[0]!.id
  const detail = await admin<{ content: { version: number } }>(request, 'GET', `/reviews/${id}`)
  return { id, version: detail.content.version }
}

export async function approveReview(request: APIRequestContext, vendorId: string, subject: 'brand_profile' | 'product'): Promise<void> {
  const review = await waiting(request, vendorId, subject)
  await admin(request, 'POST', `/reviews/${review.id}/approve`, { version: review.version })
}

export async function rejectReview(request: APIRequestContext, vendorId: string, subject: 'brand_profile' | 'product', reason: string): Promise<void> {
  const review = await waiting(request, vendorId, subject)
  await admin(request, 'POST', `/reviews/${review.id}/reject`, { version: review.version, reason })
}
