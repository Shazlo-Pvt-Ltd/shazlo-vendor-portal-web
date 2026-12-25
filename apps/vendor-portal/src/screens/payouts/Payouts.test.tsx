import { screen, waitFor, within } from '@testing-library/react'
import { beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest'
import { DEMO_LOGIN, DEMO_STAFF } from '../../mocks/db'
import { renderApp } from '../../test/render'
import { addNewSeller, NEW_SELLER } from '../overview/testing'
import { setupMockApi } from '../../test/server'

const SLOW = { timeout: 8000 }
vi.setConfig({ testTimeout: 40_000, hookTimeout: 60_000 })

beforeAll(async () => {
  await Promise.all([import('./Payouts'), import('../hubs/AccountHub')])
})

const { db } = setupMockApi()
const kalki = () => db().vendors.find((v) => v.name === 'Kalki Studio')!

type User = Awaited<ReturnType<typeof renderApp>>['user']

async function paste(user: User, field: HTMLElement, text: string) {
  await user.clear(field)
  await user.click(field)
  await user.paste(text)
}

describe('Payouts page', () => {
  it('is in the sidebar, and saves a bank account without leaving the page', async () => {
    const { user, router } = await renderApp({ route: '/' })
    const nav = await screen.findByRole('navigation', { name: 'Seller sections' }, SLOW)
    await user.click(within(nav).getByRole('link', { name: 'Payouts' }))
    expect(await screen.findByRole('heading', { level: 1, name: 'Payouts' }, SLOW)).toBeInTheDocument()
    expect(within(nav).getByRole('link', { name: 'Payouts' })).toHaveAttribute('aria-current', 'page')
    expect(screen.queryByRole('link', { name: 'Back to Store details' })).toBeNull()

    await user.click(await screen.findByRole('radio', { name: 'Bank account' }, SLOW))
    const field = (name: string) => screen.getByRole('textbox', { name })
    await paste(user, field('Account holder name'), 'Kalki Studio LLP')
    await paste(user, field('Account number'), '50100123454821')
    await paste(user, field('Account number again'), '50100123454821')
    await paste(user, field('IFSC code'), 'HDFC0001234')
    await paste(user, screen.getByLabelText('Your Shazlo password'), DEMO_LOGIN.password)
    await user.click(screen.getByRole('button', { name: 'Save' }))

    expect(await screen.findByText('Payouts saved', {}, SLOW)).toBeInTheDocument()
    expect(router.state.location.pathname).toBe('/payouts')
    expect(screen.getByText('HDFC Bank •••• 4821')).toBeInTheDocument()
    expect(db().stores.get(kalki().id)!.payout).toEqual({ method: 'bank', holder_name: 'Kalki Studio LLP', account_number: '50100123454821', ifsc: 'HDFC0001234' })
    // Nothing secret stays in the form.
    await waitFor(() => expect(field('Account number')).toHaveValue(''))
    expect(screen.getByLabelText('Your Shazlo password')).toHaveValue('')
  })

  it('takes "Payouts saved" away on the next Save, and brings a failed save into view', async () => {
    const shown: Element[] = []
    const before = Element.prototype.scrollIntoView
    Element.prototype.scrollIntoView = function (this: Element) {
      shown.push(this)
    }
    onTestFinished(() => {
      Element.prototype.scrollIntoView = before
    })
    const { user } = await renderApp({ route: '/payouts' })
    const fill = async () => {
      await user.click(await screen.findByRole('radio', { name: 'UPI ID' }, SLOW))
      await paste(user, screen.getByRole('textbox', { name: 'UPI ID' }), 'kalki@okhdfcbank')
      await paste(user, screen.getByLabelText('Your Shazlo password'), DEMO_LOGIN.password)
    }
    await fill()
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByText('Payouts saved', {}, SLOW)).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByText('Some answers need fixing')).toBeInTheDocument()
    expect(screen.queryByText('Payouts saved')).toBeNull()

    for (const [fault, message] of [
      [{ status: 500, code: 'internal', message: 'It broke, try again.' }, /It broke, try again\./],
      [{ status: 429, code: 'rate_limited', message: 'Too many attempts.' }, /Too many attempts/],
    ] as const) {
      await fill()
      shown.length = 0
      db().faults.push({ path: '/v1/vendor/store-details/payout', method: 'PUT', ...fault })
      await user.click(screen.getByRole('button', { name: 'Save' }))
      await waitFor(() => expect(shown.some((el) => message.test(el.textContent ?? ''))).toBe(true), SLOW)
    }
  })

  it('says a very long account holder name is too long, before sending it', async () => {
    const { user } = await renderApp({ route: '/payouts' })
    await user.click(await screen.findByRole('radio', { name: 'Bank account' }, SLOW))
    await paste(user, screen.getByRole('textbox', { name: 'Account holder name' }), 'K'.repeat(401))
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByRole('link', { name: 'Keep the name to 200 characters.' })).toBeInTheDocument()
  })

  it('blocks adding products until the payout is saved', async () => {
    for (const route of ['/products/new', '/products/import']) {
      const { router, unmount } = await renderApp({ route })
      await waitFor(() => expect(router.state.location.pathname).toBe('/payouts'), SLOW)
      expect(await screen.findByText('Save these before you add products', {}, SLOW)).toBeInTheDocument()
      unmount()
    }
  })

  it('lets products be added once a payout is saved', async () => {
    db().stores.get(kalki().id)!.payout = { method: 'upi', upi_id: 'kalki@okhdfcbank' }
    const { router } = await renderApp({ route: '/products/new' })
    expect(await screen.findByRole('textbox', { name: /title|name/i }, SLOW)).toBeInTheDocument()
    expect(router.state.location.pathname).toBe('/products/new')
  })

  it('sees a payout that another tab saved a moment ago', async () => {
    const { user, router, queryClient } = await renderApp({ route: '/payouts' })
    await screen.findByText('Save these before you add products', {}, SLOW)
    // As in the app, where an answer counts as fresh for a while.
    queryClient.setDefaultOptions({ queries: { retry: false, staleTime: 30_000 } })
    db().stores.get(kalki().id)!.payout = { method: 'upi', upi_id: 'kalki@okhdfcbank' }
    await user.click(screen.getByRole('link', { name: /^Products/ }))
    await user.click(await within(screen.getByRole('main')).findByRole('link', { name: 'Bulk import' }, SLOW))
    expect(await screen.findByRole('dialog', { name: 'Bulk import' }, SLOW)).toBeInTheDocument()
    expect(router.state.location.pathname).toBe('/products/import')
  })

  it('tells staff to ask the owner, instead of showing them the editor', async () => {
    await renderApp({ route: '/products/new', credentials: DEMO_STAFF })
    expect(await screen.findByText('The account owner needs to save the payout details first. Ask them to open Payouts.', {}, SLOW)).toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 1, name: 'New product' })).toBeInTheDocument()
  })

  it('names the page when the store details did not load', async () => {
    db().faults.push({ path: '/v1/vendor/store-details', method: 'GET', status: 500 }, { path: '/v1/vendor/store-details', method: 'GET', status: 500 }, { path: '/v1/vendor/store-details', method: 'GET', status: 500 })
    await renderApp({ route: '/products/import' })
    expect(await screen.findByRole('button', { name: 'Try again' }, SLOW)).toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 1, name: 'Bulk import' })).toBeInTheDocument()
  })

  it('takes a new owner from Home to Payouts once, not every time', async () => {
    addNewSeller(db())
    const { user, router } = await renderApp({ route: '/login', signedIn: false })
    await user.type(await screen.findByLabelText('Work email', {}, SLOW), NEW_SELLER.email)
    await user.type(screen.getByLabelText('Password'), NEW_SELLER.password)
    await user.click(screen.getByRole('button', { name: 'Sign in' }))
    await waitFor(() => expect(router.state.location.pathname).toBe('/payouts'), SLOW)
    const nav = await screen.findByRole('navigation', { name: 'Seller sections' }, SLOW)
    expect(await screen.findByText('Save these before you add products', {}, SLOW)).toBeInTheDocument()
    await user.click(within(nav).getByRole('link', { name: 'Overview' }))
    expect(await screen.findByRole('heading', { name: 'Nothing reviewed yet' }, SLOW)).toBeInTheDocument()
    expect(router.state.location.pathname).toBe('/')
  })

  it('leaves a new owner on Home when a reload restores the session', async () => {
    addNewSeller(db())
    const { router } = await renderApp({ route: '/', credentials: NEW_SELLER })
    expect(await screen.findByRole('heading', { name: 'Nothing reviewed yet' }, SLOW)).toBeInTheDocument()
    expect(router.state.location.pathname).toBe('/')
  })

  it('leaves a seller who already has products on Home', async () => {
    const { router } = await renderApp({ route: '/' })
    await screen.findByRole('navigation', { name: 'Seller sections' }, SLOW)
    await waitFor(() => expect(screen.getByRole('heading', { level: 1 })).toBeInTheDocument(), SLOW)
    expect(router.state.location.pathname).toBe('/')
  })

  it('is listed on the Account page for owners', async () => {
    await renderApp({ route: '/account', viewport: 'mobile' })
    const list = await screen.findByRole('navigation', { name: 'Account pages' }, SLOW)
    expect(within(list).getByRole('link', { name: /^Payouts/ })).toHaveAttribute('href', '/payouts')
  })

  it('is not offered to staff, and its address shows them no form', async () => {
    await renderApp({ route: '/payouts', credentials: DEMO_STAFF })
    const nav = await screen.findByRole('navigation', { name: 'Seller sections' }, SLOW)
    expect(within(nav).queryByRole('link', { name: 'Payouts' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()
  })
})
