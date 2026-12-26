import { expect, test } from '@playwright/test'
import { suspendVendor } from './support/admin'
import { E2E, PASSWORD, uniqueEmail } from './support/env'
import { emailTo, linkIn } from './support/mail'
import { fakeImageHost } from './support/photos'
import { fillProduct } from './support/product'
import { makeSeller, signIn } from './support/seller'

test('@phone vendor-api unreachable mid-save keeps the text, says so on screen, and a retry works', async ({ page, request }) => {
  test.slow()
  const seller = await makeSeller(request, 'offline')
  await signIn(page, seller.email, '/brand')
  const story = page.getByRole('textbox', { name: /^Story/ })
  await expect(story).toBeVisible()

  const api = `${E2E.vendorApiUrl}/v1/vendor/**`
  await page.route(api, (route) => route.abort())
  const text = 'Written while the connection was gone.'
  await story.fill(text)
  await page.getByRole('button', { name: 'Submit for review' }).click()
  await expect(page.getByRole('alert').filter({ hasText: /reach|connection|did not/i }).first()).toBeInViewport()
  await expect(story).toHaveValue(text)

  await page.unroute(api)
  await page.getByRole('button', { name: 'Submit for review' }).click()
  await expect(page.getByText('Sent for review. Your brand page goes live once we approve it.')).toBeInViewport()
  await page.reload()
  await expect(story).toHaveValue(text)
})

test('a double click on submit sends one submission', async ({ page, request }) => {
  test.slow()
  const seller = await makeSeller(request, 'double')
  await signIn(page, seller.email)
  await fakeImageHost(page, seller.email)
  await fillProduct(page, 'Twice clicked kurta', false)

  let sends = 0
  page.on('request', (r) => {
    if (r.method() === 'POST' && r.url().endsWith('/submit')) sends += 1
  })
  await page.getByRole('button', { name: 'Send for review' }).dblclick()
  await expect(page.getByText('Sent for review. We usually decide within 24 hours.')).toBeInViewport()
  expect(sends).toBe(1)
})

test('@phone a very long word in a product’s name stays on the screen', async ({ page, request }) => {
  const seller = await makeSeller(request, 'longname')
  await signIn(page, seller.email, '/products/new')
  if ((page.viewportSize()?.width ?? 0) < 900) await page.getByRole('button', { name: 'Next', exact: true }).click()
  const name = 'X'.repeat(120)
  await page.getByRole('textbox', { name: 'Name' }).fill(name)
  await expect(page.getByText(/Saved · /).first()).toBeVisible()
  // Everything on the page that says the name, and which of it runs past the right edge. Text that is
  // shortened on purpose (an ellipsis) hides its overflow and is left out.
  const found = await page.evaluate((name) => {
    const limit = document.documentElement.clientWidth
    const saying = [...document.querySelectorAll<HTMLElement>('h1, h2, p, div')].filter((el) => el.textContent?.includes(name))
    const past = saying.filter((el) => getComputedStyle(el).overflowX === 'visible' && el.getBoundingClientRect().left + el.scrollWidth > limit + 1)
    return { saying: saying.length, past: past.map((el) => el.tagName + ' ' + el.className) }
  }, name)
  expect(found.saying).toBeGreaterThan(0)
  expect(found.past).toEqual([])
})

test('a save from one tab keeps what another tab changed', async ({ page, context, request }) => {
  test.slow()
  const seller = await makeSeller(request, 'tabs')
  await signIn(page, seller.email, '/products/new')
  await page.getByRole('textbox', { name: 'Name' }).fill('Shared kurta')
  await expect(page).not.toHaveURL(/\/products\/new$/)
  await expect(page.getByText(/^Saved · /).first()).toBeVisible()

  const other = await context.newPage()
  await other.goto(page.url())
  const material = other.waitForResponse((r) => r.request().method() === 'PUT' && r.ok())
  await other.getByRole('textbox', { name: 'Material' }).fill('Silk, from the second tab')
  await material
  await other.close()

  // A save sends only what this tab changed, on top of the product as it is now.
  const saved = page.waitForResponse((r) => r.request().method() === 'PUT' && r.ok())
  await page.getByRole('textbox', { name: 'Description' }).fill('From the first tab')
  await saved
  await page.reload()
  await expect(page.getByRole('textbox', { name: 'Material' })).toHaveValue('Silk, from the second tab')
  await expect(page.getByRole('textbox', { name: 'Description' })).toHaveValue('From the first tab')
})

test('a seller cannot open another seller’s product', async ({ page, request }) => {
  test.slow()
  const owner = await makeSeller(request, 'owner')
  await signIn(page, owner.email, '/products/new')
  await page.getByRole('textbox', { name: 'Name' }).fill('Only mine')
  await expect(page).not.toHaveURL(/\/products\/new$/)
  const address = new URL(page.url()).pathname
  await page.getByRole('button', { name: 'Sign out' }).click()

  const other = await makeSeller(request, 'other')
  await signIn(page, other.email)
  await page.goto(address)
  await expect(page.getByText('We could not find that product')).toBeVisible()
  await expect(page.getByText('Only mine')).toHaveCount(0)
})

test('a used or wrong verification link says so, and a wrong password does not sign in', async ({ page, request }) => {
  const seller = await makeSeller(request, 'links', { approved: false })
  const used = linkIn(await emailTo(request, seller.email, /verify your email/i), '/verify-email')
  for (const link of [used, `${E2E.portalUrl}/verify-email#token=not-a-token`]) {
    await page.goto('about:blank')
    await page.goto(link)
    await page.getByLabel('Password', { exact: true }).fill(PASSWORD)
    await page.getByRole('button', { name: 'Confirm my email' }).click()
    await expect(page.getByText('That password is not right, or this link has expired or was already used.')).toBeVisible()
  }

  for (const email of [seller.email, uniqueEmail('nobody')]) {
    await page.goto('/login')
    await page.getByLabel('Work email').fill(email)
    await page.getByLabel('Password', { exact: true }).fill('not the password at all')
    await page.getByRole('button', { name: 'Sign in' }).click()
    await expect(page.getByRole('alert')).toBeInViewport()
    await expect(page).toHaveURL(/\/login$/)
  }
})

test('a suspended seller is stopped, signed in or not', async ({ page, request }) => {
  test.slow()
  const seller = await makeSeller(request, 'suspended')
  await signIn(page, seller.email)
  await suspendVendor(request, seller.vendorId)
  await page.reload()
  await expect(page.getByRole('heading', { level: 1, name: 'Sign in to your seller account' })).toBeVisible()
  await page.getByLabel('Work email').fill(seller.email)
  await page.getByLabel('Password', { exact: true }).fill('e2e seller passphrase 4821')
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.getByText("This account can't use Shazlo Seller")).toBeInViewport()
  await expect(page.getByRole('navigation', { name: 'Seller sections' })).toHaveCount(0)
})
