import { act, configure, screen, waitFor, within } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest'
import { DEMO_LOGIN, type MockDb } from '../mocks/db'
import { renderApp, type Viewport } from '../test/render'
import { server, setupMockApi } from '../test/server'

// What a seller typed is never lost without a word: when the network drops, when the server refuses
// a value, and when they leave the page.

configure({ asyncUtilTimeout: 8000, defaultHidden: true })
vi.setConfig({ testTimeout: 45_000, hookTimeout: 120_000 })

const { db } = setupMockApi()

beforeAll(async () => {
  await Promise.all([import('./products/ProductEditor'), import('./products/ProductList'), import('./store/StoreSection'), import('./store/StoreDetails'), import('./brand/BrandEditor')])
})

type User = Awaited<ReturnType<typeof renderApp>>['user']
const record = (sku: string, from: MockDb = db()) => from.products.find((p) => p.sku === sku)!
const content = (sku: string) => (record(sku).working ?? record(sku).live)!.content
const productRoute = (sku: string) => `/products/${record(sku).id}`
const store = () => db().stores.get(db().vendors.find((v) => v.name === 'Kalki Studio')!.id)!

/** Adding a product waits for the store details; everything but the payout is filled in the demo. */
const newProduct = (options: { viewport?: Viewport } = {}) => {
  store().payout = { method: 'upi', upi_id: 'kalki@okhdfcbank' }
  return renderApp({ route: '/products/new', ...options })
}

/** The crumb, the sidebar row or the phone's Back: any link inside the app. */
const goToProducts = (user: User) => user.click(within(screen.getByRole('navigation', { name: 'Breadcrumb' })).getByText('Products'))
const sidebar = (user: User, name: string) => user.click(within(screen.getAllByRole('navigation').find((n) => within(n).queryByText('Review status'))!).getByText(name))
const leaveDialog = (name: string) => screen.findByRole('dialog', { name })
const stay = async (user: User, ask: HTMLElement) => {
  await user.click(within(ask).getByRole('button', { name: 'Stay' }))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
}

function hold(method: 'get' | 'post' | 'put', path: string) {
  let release = () => {}
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  server.use(http[method](path, async () => {
    await gate
  }))
  onTestFinished(() => release())
  return () => release()
}

describe('the product editor', () => {
  it('keeps the form when reading the product again fails', async () => {
    const { user, queryClient } = await renderApp({ route: productRoute('KS-KAL-011') })
    const selling = await screen.findByLabelText('Selling price')
    // Waits for a size, so only this page has it.
    await user.type(selling, '1499')
    server.use(http.get(`*/v1/vendor/products/${record('KS-KAL-011').id}`, () => HttpResponse.json({ error: { code: 'internal_error', message: 'Down' } }, { status: 500 })))
    await act(() => queryClient.invalidateQueries({ queryKey: ['product'] }))
    await act(() => queryClient.invalidateQueries())
    expect(screen.getByLabelText('Selling price')).toBe(selling)
    expect(selling).toHaveValue('1499')
    expect(screen.queryByText('This product did not load')).toBeNull()
  })

  it('shows what the server refused on its field, not as a lost connection, and saves once it is fixed', async () => {
    const { user } = await renderApp({ route: productRoute('KS-KAL-011') })
    const material = await screen.findByLabelText('Material')
    const id = record('KS-KAL-011').id
    server.use(http.put(`*/v1/vendor/products/${id}`, () => HttpResponse.json({ error: { code: 'validation_error', message: 'Check the fields', details: [{ loc: ['body', 'fabric'], msg: 'Remove the words we cannot show.', type: 'value_error' }] } }, { status: 422 }), { once: true }))
    await user.type(material, 'Kala cotton')
    expect(await screen.findByText('Not saved. Fix the highlighted fields.')).toBeInTheDocument()
    expect(material).toHaveAttribute('aria-invalid', 'true')
    expect(material).toHaveAccessibleDescription('Remove the words we cannot show.')
    expect(screen.queryByText(/Check your connection/)).toBeNull()

    await user.type(material, ' twill')
    expect(material).not.toHaveAttribute('aria-invalid', 'true')
    await waitFor(() => expect(content('KS-KAL-011').fabric).toBe('Kala cotton twill'))
  })

  it('leaves out the hidden characters that come with text pasted from Word or WhatsApp', async () => {
    const { user } = await renderApp({ route: productRoute('KS-KAL-011') })
    const material = await screen.findByLabelText('Material')
    await user.click(material)
    // A soft hyphen, a left-to-right mark, a zero-width space and a byte order mark; the joiner in क्‍ष stays.
    await user.paste('Hand\u00ADloom\u200E cot\u200Bton \uFEFFक्\u200Dष')
    await waitFor(() => expect(content('KS-KAL-011').fabric).toBe('Handloom cotton क्\u200Dष'))
  })

  it('asks before leaving a new product that has no name yet', async () => {
    const { user, router } = await newProduct()
    await user.type(await screen.findByLabelText('Description'), 'Block printed in Bhuj')
    await goToProducts(user)
    const ask = await leaveDialog('Leave this product?')
    expect(ask).toHaveTextContent('This new product is not saved yet.')
    await stay(user, ask)
    expect(router.state.location.pathname).toBe('/products/new')
    expect(screen.getByLabelText('Description')).toHaveValue('Block printed in Bhuj')
  })

  it('lets an untouched new product go without a word', async () => {
    const { user, router } = await newProduct()
    await screen.findByLabelText('Description')
    await goToProducts(user)
    await waitFor(() => expect(router.state.location.pathname).toBe('/products'))
  })

  it('does not pull the seller back when the draft is created after they left', async () => {
    const release = hold('post', '*/v1/vendor/products')
    const before = db().products.length
    const { user, router } = await newProduct()
    await user.type(await screen.findByLabelText('Name'), 'Bagru dupatta')
    await waitFor(() => expect(screen.getByText('Saving…')).toBeInTheDocument())
    await goToProducts(user)
    await user.click(within(await leaveDialog('Leave this product?')).getByRole('button', { name: 'Leave anyway' }))
    await waitFor(() => expect(router.state.location.pathname).toBe('/products'))
    release()
    await waitFor(() => expect(db().products.length).toBe(before + 1))
    await act(() => new Promise((resolve) => setTimeout(resolve, 300)))
    expect(router.state.location.pathname).toBe('/products')
  })

  it.each([
    ['mrp_paise', 'MRP (optional)', '999999'],
    ['other_colours', 'Other colour 1', 'Ivory'],
  ])('shows a refused %s on its field, not as a lost connection', async (name, label, typed) => {
    const { user } = await renderApp({ route: productRoute('KS-KAL-011') })
    await screen.findByLabelText('Material')
    const loc = name === 'mrp_paise' ? ['body', 'variants', 0, name] : ['body', name, 0]
    server.use(http.put(`*/v1/vendor/products/${record('KS-KAL-011').id}`, () => HttpResponse.json({ error: { code: 'validation_error', message: 'Check the fields', details: [{ loc, msg: 'That value is not accepted.', type: 'value_error' }] } }, { status: 422 })))
    if (name === 'other_colours') await user.click(screen.getByRole('button', { name: /Add (another )?colour/i }))
    const field = screen.getByLabelText(label)
    await user.clear(field)
    await user.type(field, typed)
    expect(await screen.findByText('Not saved. Fix the highlighted fields.')).toBeInTheDocument()
    expect(screen.getByText('That value is not accepted.')).toBeInTheDocument()
    expect(field).toHaveAttribute('aria-invalid', 'true')
  })

  it('keeps size chart measurements while the chart is closed, and asks before leaving without saving them', async () => {
    const { user, router } = await renderApp({ route: productRoute('KS-AJR-014') })
    const toggle = await screen.findByText('Size chart (optional)', { selector: 'button' })
    await user.click(toggle)
    await user.type(await screen.findByLabelText('Bust for XL, in cm'), '101')
    await user.click(toggle)
    await user.click(toggle)
    expect(await screen.findByLabelText('Bust for XL, in cm')).toHaveValue('101')

    await goToProducts(user)
    const ask = await leaveDialog('Leave this product?')
    expect(ask).toHaveTextContent('The size chart is not saved yet.')
    await stay(user, ask)
    await user.click(screen.getByText('Save size chart', { selector: 'button' }))
    expect(await screen.findByText('Size chart saved.')).toBeInTheDocument()
    await goToProducts(user)
    await waitFor(() => expect(router.state.location.pathname).toBe('/products'))
  })

  it('asks before leaving while a size chart photo is still uploading', async () => {
    const { user } = await renderApp({ route: productRoute('KS-AJR-014') })
    await user.click(await screen.findByText('Size chart (optional)', { selector: 'button' }))
    await screen.findByLabelText('Bust for XL, in cm')
    hold('post', '*/v1/vendor/assets/sign')
    await user.upload(screen.getByLabelText<HTMLInputElement>('Size chart photo file'), new File(['x'], 'chart.jpg', { type: 'image/jpeg' }))
    await goToProducts(user)
    expect(await leaveDialog('Leave this product?')).toHaveTextContent('The size chart is not saved yet.')
  })

  it('keeps size chart measurements across the phone steps', async () => {
    const { user } = await renderApp({ route: productRoute('KS-AJR-014'), viewport: 'mobile' })
    const next = () => user.click(screen.getByText('Next', { selector: 'button' }))
    await screen.findByText(/^Step 1 of 4/)
    await next()
    await screen.findByText(/^Step 2 of 4/)
    await next()
    await user.click(await screen.findByText('Size chart (optional)', { selector: 'button' }))
    await user.type(await screen.findByLabelText('Bust for XL, in cm'), '101')
    await next()
    await screen.findByText(/^Step 4 of 4/)
    // The step's own Back, below the form; the one above it leaves the editor.
    await user.click(screen.getAllByText('Back', { selector: 'button' }).at(-1)!)
    const toggle = await screen.findByText('Size chart (optional)', { selector: 'button' })
    if (toggle.getAttribute('aria-expanded') !== 'true') await user.click(toggle)
    expect(await screen.findByLabelText('Bust for XL, in cm')).toHaveValue('101')
  })
})

/** Requests that send something for review, as the server saw them. */
function sends() {
  const seen: string[] = []
  const listener = ({ request }: { request: Request }) => {
    const { pathname } = new URL(request.url)
    if (request.method === 'POST' && pathname.endsWith('/submit')) seen.push(pathname)
  }
  server.events.on('request:start', listener)
  onTestFinished(() => server.events.removeListener('request:start', listener))
  return seen
}

/** What the browser asks before closing or reloading the tab: true when it warns. */
function closingWarns() {
  const event = new Event('beforeunload', { cancelable: true })
  window.dispatchEvent(event)
  return event.defaultPrevented
}

const settle = (ms: number) => act(() => new Promise((resolve) => setTimeout(resolve, ms)))
const photo = (name: string) => new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], name, { type: 'image/png' })

/** The sent-back jacket, edited since: a complete draft, ready to send. */
function readyJacket() {
  store().payout = { method: 'upi', upi_id: 'kalki@okhdfcbank' }
  const jacket = record('KS-KMJ-007')
  jacket.working!.state = 'editing'
  jacket.working!.version = 2
  jacket.status = 'draft'
  return jacket
}
const sendJacket = () => screen.getByRole('button', { name: 'Send for review again' })
const extras = (sku: string) => content(sku).images.filter((image) => image.angle === 'extra').length

describe('sending a product for review', () => {
  it('waits for a photo that is still on its way, and sends it along', async () => {
    readyJacket()
    const before = extras('KS-KMJ-007')
    const release = hold('post', '*/v1/vendor/assets/sign')
    const sent = sends()
    const { user } = await renderApp({ route: productRoute('KS-KMJ-007') })
    await user.upload(await screen.findByLabelText('Product photo files'), photo('one-more.png'))
    await screen.findByText('Uploading…')
    await user.click(sendJacket())
    expect(await screen.findByRole('button', { name: 'Sending…' })).toBeDisabled()
    await settle(400)
    expect(sent).toHaveLength(0)

    release()
    expect(await screen.findByText(/^Sent for review\./)).toBeInTheDocument()
    expect(sent).toHaveLength(1)
    expect(extras('KS-KMJ-007')).toBe(before + 1)
  })

  it('sends nothing when a photo did not upload, and says what to do', async () => {
    readyJacket()
    const sent = sends()
    const { user } = await renderApp({ route: productRoute('KS-KMJ-007') })
    server.use(http.post('*/v1/vendor/assets/sign', () => HttpResponse.error()))
    await user.upload(await screen.findByLabelText('Product photo files'), photo('one-more.png'))
    await user.click(sendJacket())
    expect(await screen.findByText('1 photo did not upload, so we have not sent this for review. Try it again or remove it, then send.')).toBeInTheDocument()
    expect(sent).toHaveLength(0)
    expect(sendJacket()).toBeEnabled()
  })

  it('sends nothing after the seller has left while it waited', async () => {
    readyJacket()
    const release = hold('post', '*/v1/vendor/assets/sign')
    const sent = sends()
    const { user, router } = await renderApp({ route: productRoute('KS-KMJ-007') })
    await user.upload(await screen.findByLabelText('Product photo files'), photo('one-more.png'))
    await screen.findByText('Uploading…')
    await user.click(sendJacket())
    await goToProducts(user)
    await user.click(within(await leaveDialog('Leave this product?')).getByRole('button', { name: 'Leave anyway' }))
    await waitFor(() => expect(router.state.location.pathname).toBe('/products'))
    release()
    await settle(500)
    expect(sent).toHaveLength(0)
    expect(record('KS-KMJ-007').status).toBe('draft')
  })

  it('asks for the name when it was cleared, instead of sending the old one', async () => {
    readyJacket()
    const sent = sends()
    const { user } = await renderApp({ route: productRoute('KS-KMJ-007') })
    const name = await screen.findByLabelText('Name')
    await user.clear(name)
    await user.click(sendJacket())
    await waitFor(() => expect(name).toHaveAttribute('aria-invalid', 'true'))
    expect(sent).toHaveLength(0)
    await user.type(name, 'Kutch Jacket')
    expect(name).not.toHaveAttribute('aria-invalid', 'true')
    await user.click(sendJacket())
    expect(await screen.findByText(/^Sent for review\./)).toBeInTheDocument()
    expect(content('KS-KMJ-007').title).toBe('Kutch Jacket')
  })
})

describe('closing the tab', () => {
  it('warns while an edit to a product is not on the server yet', async () => {
    const { user } = await renderApp({ route: productRoute('KS-KAL-011') })
    const material = await screen.findByLabelText('Material')
    expect(closingWarns()).toBe(false)
    const release = hold('put', `*/v1/vendor/products/${record('KS-KAL-011').id}`)
    await user.type(material, 'Kala cotton')
    expect(closingWarns()).toBe(true)
    await screen.findByText('Saving…')
    expect(closingWarns()).toBe(true)
    release()
    await screen.findByText('Saved · just now')
    expect(closingWarns()).toBe(false)
  })

  it('warns while an edit to the brand page is not on the server yet', async () => {
    const { user } = await renderApp({ route: '/brand' })
    const place = await screen.findByRole('textbox', { name: 'Based in' })
    expect(closingWarns()).toBe(false)
    const release = hold('put', '*/v1/vendor/brand-profile')
    await user.clear(place)
    await user.paste('Bhuj, Gujarat')
    expect(closingWarns()).toBe(true)
    release()
    await screen.findByText('Saved · just now')
    expect(closingWarns()).toBe(false)
  })
})

describe('store details and payouts', () => {
  async function open(route: string, viewport?: Viewport) {
    const view = await renderApp({ route, viewport })
    await screen.findByRole('button', { name: 'Save' })
    return view
  }

  it('asks before leaving with an answer that is not saved', async () => {
    const { user, router } = await open('/store/details/returns')
    await user.click(screen.getByRole('radio', { name: 'No returns' }))
    await sidebar(user, 'Products')
    const ask = await leaveDialog('Leave without saving?')
    expect(ask).toHaveTextContent('Your changes on this page are not saved.')
    await stay(user, ask)
    expect(router.state.location.pathname).toBe('/store/details/returns')
    expect(screen.getByRole('radio', { name: 'No returns' })).toBeChecked()

    await sidebar(user, 'Products')
    await user.click(within(await leaveDialog('Leave without saving?')).getByRole('button', { name: 'Leave anyway' }))
    await waitFor(() => expect(router.state.location.pathname).toBe('/products'))
    expect(store().returns).not.toMatchObject({ window_days: 0 })
  })

  it('leaves without a word when nothing changed, and after a save', async () => {
    const { user, router } = await open('/store/details/returns')
    await user.click(screen.getByRole('radio', { name: 'No returns' }))
    await user.click(screen.getByRole('radio', { name: '7 days' }))
    await sidebar(user, 'Products')
    await waitFor(() => expect(router.state.location.pathname).toBe('/products'))

    await act(() => router.navigate('/store/details/returns'))
    await user.click(await screen.findByRole('radio', { name: 'No returns' }))
    await user.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(router.state.location.pathname).toBe('/store/details'))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('asks before leaving Payouts with only the password typed, and not after saving', async () => {
    const { user, router } = await open('/payouts')
    await user.click(screen.getByLabelText('Your Shazlo password'))
    await user.paste(DEMO_LOGIN.password)
    await sidebar(user, 'Products')
    await stay(user, await leaveDialog('Leave without saving?'))
    await user.click(screen.getByRole('radio', { name: 'UPI ID' }))
    await user.click(screen.getByRole('textbox', { name: 'UPI ID' }))
    await user.paste('kalki@okhdfcbank')
    await user.click(screen.getByRole('button', { name: 'Save' }))
    await screen.findByText('Payouts saved')
    await sidebar(user, 'Products')
    await waitFor(() => expect(router.state.location.pathname).toBe('/products'))
  })
})

describe('the brand page', () => {
  const brandDraft = () => db().brands.get(db().vendors.find((v) => v.name === 'Kalki Studio')!.id)!.find((v) => v.state !== 'published')!
  const submitButton = () => screen.getByRole('button', { name: 'Submit for review' })

  it('waits for a cover that is still on its way, and sends it along', async () => {
    const release = hold('post', '*/v1/vendor/assets/sign')
    const sent = sends()
    const { user } = await renderApp({ route: '/brand' })
    const before = brandDraft().content.banner_asset_id
    await user.upload(await screen.findByLabelText('Cover image file'), photo('cover.png'))
    await user.click(submitButton())
    expect(await screen.findByRole('button', { name: 'Sending for review…' })).toBeDisabled()
    await settle(400)
    expect(sent).toHaveLength(0)

    release()
    expect(await screen.findByText(/^Sent for review\./)).toBeInTheDocument()
    expect(sent).toHaveLength(1)
    expect(brandDraft().state).toBe('pending_review')
    expect(brandDraft().content.banner_asset_id).not.toBe(before)
  })

  it('waits for a logo picked while the cover is still on its way too', async () => {
    const releaseCover = hold('post', '*/v1/vendor/assets/sign')
    const sent = sends()
    const { user } = await renderApp({ route: '/brand' })
    await user.upload(await screen.findByLabelText('Cover image file'), photo('cover.png'))
    await user.click(submitButton())
    await screen.findByRole('button', { name: 'Sending for review…' })
    // The cover's signature is already being waited for; this holds the logo's.
    const releaseLogo = hold('post', '*/v1/vendor/assets/sign')
    await user.upload(screen.getByLabelText('Logo file'), photo('logo.png'))
    releaseCover()
    await settle(600)
    expect(sent).toHaveLength(0)

    releaseLogo()
    expect(await screen.findByText(/^Sent for review\./)).toBeInTheDocument()
    expect(sent).toHaveLength(1)
  })

  it('sends nothing when the cover did not upload', async () => {
    const sent = sends()
    const { user } = await renderApp({ route: '/brand' })
    const input = await screen.findByLabelText('Cover image file')
    server.use(http.post('*/v1/vendor/assets/sign', () => HttpResponse.error()))
    const release = hold('post', '*/v1/vendor/assets/sign')
    await user.upload(input, photo('cover.png'))
    await user.click(submitButton())
    release()
    expect(await screen.findByText('A photo did not upload, so we have not sent your page for review. Try it again, or keep the one you had and send.')).toBeInTheDocument()
    expect(sent).toHaveLength(0)
    expect(submitButton()).toBeEnabled()
  })

  it('says a photo did not upload before sending with the old one', async () => {
    const sent = sends()
    const { user } = await renderApp({ route: '/brand' })
    server.use(http.post('*/v1/vendor/assets/sign', () => HttpResponse.error(), { once: true }))
    await user.upload(await screen.findByLabelText('Cover image file'), photo('cover.png'))
    await screen.findByRole('button', { name: 'Try again' })
    await user.click(submitButton())
    expect(await screen.findByText(/^A photo did not upload, so we have not sent/)).toBeInTheDocument()
    expect(sent).toHaveLength(0)
    // Pressed again, the seller keeps the cover they had.
    await user.click(submitButton())
    expect(await screen.findByText(/^Sent for review\./)).toBeInTheDocument()
    expect(sent).toHaveLength(1)
  })

  it('asks before leaving while a photo is on its way', async () => {
    hold('post', '*/v1/vendor/assets/sign')
    const { user } = await renderApp({ route: '/brand' })
    await user.upload(await screen.findByLabelText('Logo file'), photo('logo.png'))
    await screen.findByRole('progressbar', { name: 'Uploading logo' })
    expect(closingWarns()).toBe(true)
    await sidebar(user, 'Products')
    await stay(user, await leaveDialog('Leave without saving?'))
  })

  it('asks before leaving while a field that cannot be saved holds back the rest', async () => {
    const { user, router } = await renderApp({ route: '/brand' })
    const website = await screen.findByRole('textbox', { name: 'Website (optional)' })
    await user.clear(website)
    await user.paste('kalki studio')
    const place = screen.getByRole('textbox', { name: 'Based in' })
    await user.clear(place)
    await user.paste('Bhuj, Gujarat')
    await sidebar(user, 'Products')
    const ask = await leaveDialog('Leave without saving?')
    await stay(user, ask)
    expect(place).toHaveValue('Bhuj, Gujarat')

    // Fixed: the rest saves on its own, and leaving is quiet.
    await user.clear(website)
    await screen.findByText('Saved · just now')
    await sidebar(user, 'Products')
    await waitFor(() => expect(router.state.location.pathname).toBe('/products'))
  })

  it('asks before leaving after a save that failed', async () => {
    const { user } = await renderApp({ route: '/brand' })
    const place = await screen.findByRole('textbox', { name: 'Based in' })
    server.use(http.put('*/v1/vendor/brand-profile/draft', () => HttpResponse.error()), http.put('*/v1/vendor/brand-profile', () => HttpResponse.error()))
    await user.clear(place)
    await user.paste('Bhuj, Gujarat')
    await screen.findByText(/^Not saved\./)
    await sidebar(user, 'Products')
    await stay(user, await leaveDialog('Leave without saving?'))
    expect(place).toHaveValue('Bhuj, Gujarat')
  })
})

describe('the product list', () => {
  it('reports what went before the connection dropped, and shows it as sent', async () => {
    const { user } = await renderApp({ route: '/products?status=draft' })
    const table = await screen.findByRole('table')
    await waitFor(() => expect(within(table).getAllByRole('checkbox').length).toBeGreaterThan(3))
    let calls = 0
    server.use(
      http.post('*/v1/vendor/products/:id/submit', ({ params }) => {
        calls += 1
        if (calls > 1) return HttpResponse.error()
        const product = db().products.find((p) => p.id === params.id)!
        product.status = 'pending_review'
        return HttpResponse.json({ ...product, id: product.id, status: 'pending_review' })
      }),
    )
    await user.click(within(table).getAllByRole('checkbox')[0]!)
    await user.click(within(screen.getByRole('region', { name: 'Bulk actions' })).getByRole('button', { name: 'Send for review' }))
    expect(await screen.findByText(/^1 of 3 /)).toBeInTheDocument()
    expect(screen.getAllByText(/Could not reach the server/).length).toBeGreaterThan(0)
    // The connection is down: the rest are not tried one by one.
    expect(calls).toBe(2)
  })
})

describe('the bell', () => {
  it('does not say there is nothing when the decisions could not be read, and tries again', async () => {
    server.use(http.get('*/v1/vendor/submissions', () => HttpResponse.json({ error: { code: 'internal_error', message: 'Down' } }, { status: 500 })))
    const { user } = await renderApp({ route: '/help' })
    await user.click(await screen.findByRole('button', { name: /^Notifications/ }))
    const menu = await screen.findByRole('menu')
    expect(await within(menu).findByText('Review decisions did not load')).toBeInTheDocument()
    expect(within(menu).queryByText(/Nothing new/)).toBeNull()
    server.resetHandlers()
    await user.click(within(menu).getByText('Try again'))
    await waitFor(() => expect(within(menu).getAllByRole('menuitem').length).toBeGreaterThan(2))
    expect(within(menu).queryByText('Review decisions did not load')).toBeNull()
  })
})
