import { expect, type APIRequestContext, type Page } from '@playwright/test'
import type { SignupBody } from '../../src/api/wire'
import { approveVendor } from './admin'
import { E2E, PASSWORD, uniqueEmail } from './env'
import { emailTo, linkIn } from './mail'

export interface Seller {
  email: string
  brand: string
  vendorId: string
}

const headers = { Origin: E2E.portalUrl }

/**
 * vendor-api's sign-up with every store detail given, as the Apply screen sends it (journey.spec.ts),
 * plus the price range the Apply screen does not ask for: the brand page cannot be sent without one.
 */
function signupBody(email: string, brand: string): SignupBody {
  return {
    brand_name: brand,
    contact_name: 'E2E Owner',
    email,
    phone: '+919829012345',
    password: PASSWORD,
    terms_accepted: true,
    price_rule_accepted: true,
    sells: 'both',
    city: 'Jaipur',
    price_min_paise: 99_900,
    price_max_paise: 499_900,
    store_details: {
      delivery: { mode: 'shazlo', pickup_address: { line1: '14 Bagru Road', area: 'Sanganer', city: 'Jaipur', pin: '302029' } },
      returns: { window_days: 0, condition: null, refund_days: null },
      payment: { cash: false, upi: true },
      payout: { method: 'upi', upi_id: 'owner@okhdfcbank' },
      business: { legal_name: 'E2E Owner', gstin: null },
    },
  }
}

/** A seller of this test's own, signed up and verified through the API, and approved by default. */
export async function makeSeller(request: APIRequestContext, label: string, { approved = true } = {}): Promise<Seller> {
  const email = uniqueEmail(label)
  const brand = `E2E ${email.split('@')[0]}`.slice(0, 40)
  const signup = await request.post(`${E2E.vendorApiUrl}/v1/auth/signup`, { headers, data: signupBody(email, brand) })
  expect(signup.status(), await signup.text()).toBe(202)
  const link = linkIn(await emailTo(request, email, /verify your email/i), '/verify-email')
  const verify = await request.post(`${E2E.vendorApiUrl}/v1/auth/verify-email`, { headers, data: { token: decodeURIComponent(link.split('#token=')[1]!), password: PASSWORD } })
  expect(verify.status(), await verify.text()).toBe(204)
  const login = await request.post(`${E2E.vendorApiUrl}/v1/auth/login`, { headers, data: { email, password: PASSWORD } })
  expect(login.ok(), await login.text()).toBeTruthy()
  const { access_token } = (await login.json()) as { access_token: string }
  const me = await request.get(`${E2E.vendorApiUrl}/v1/vendor/me`, { headers: { ...headers, Authorization: `Bearer ${access_token}` } })
  const vendorId = ((await me.json()) as { vendor: { id: string } }).vendor.id
  if (approved) await approveVendor(request, vendorId)
  return { email, brand, vendorId }
}

export async function signIn(page: Page, email: string, path = '/'): Promise<void> {
  await page.goto(path === '/' ? '/login' : `/login?next=${encodeURIComponent(path)}`)
  await page.getByLabel('Work email').fill(email)
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await page.waitForURL((url) => url.pathname === path)
}
