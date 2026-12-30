import { screen, waitFor } from '@testing-library/react'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { DEMO_STAFF } from '../../mocks/db'
import { renderApp, type RenderAppOptions } from '../../test/render'
import { setupMockApi } from '../../test/server'

setupMockApi()

// The first render loads the page chunk lazily; give it time on a busy machine.
const SLOW = { timeout: 8000 }

beforeAll(async () => {
  await import('./Help')
})

async function openHelp(options: RenderAppOptions = {}) {
  const app = await renderApp({ route: '/help', ...options })
  await screen.findByRole('heading', { level: 1, name: 'Help & support' }, SLOW)
  return app
}

const questions = [
  'How long does review take?',
  'Why was my item sent back?',
  'What photos do I need for a product?',
  'How is commission set?',
  'How am I paid?',
]

describe('Help & support', () => {
  it('lists the questions on a phone, closed, and no longer says it is unfinished', async () => {
    await openHelp({ viewport: 'mobile' })
    for (const name of questions) {
      expect(screen.getByRole('button', { name })).toHaveAttribute('aria-expanded', 'false')
    }
    expect(screen.queryByText(/writing the seller guide/i)).toBeNull()
    expect(screen.queryByText(/working day/i)).toBeNull()
  })

  it.each([
    [questions[0]!, /Usually within 24 hours/, 'Open Review status', '/review'],
    [questions[1]!, /on the product or brand page, and in Review status/, 'Open Review status', '/review'],
    [questions[2]!, /front, back, detail and worn.*5 try-on photos.*up to 4 extra/, 'Open Products', '/products'],
    [questions[3]!, /applies once Shazlo agrees it/, 'See your commission', '/store/details#commission'],
    [questions[4]!, /Add your bank account or UPI ID in Payouts/, 'Open Payouts', '/payouts'],
  ])('answers "%s" and links to where it is done', async (question, answer, link, href) => {
    const { user } = await openHelp()
    await user.click(screen.getByRole('button', { name: question }))
    const region = await screen.findByRole('region', { name: question })
    expect(region).toHaveTextContent(answer)
    expect(screen.getByRole('link', { name: link })).toHaveAttribute('href', href)
  })

  it('tells staff that only the owner adds the payout details, with no link they cannot open', async () => {
    const { user } = await openHelp({ credentials: DEMO_STAFF })
    await user.click(screen.getByRole('button', { name: 'How am I paid?' }))
    expect(await screen.findByRole('region', { name: 'How am I paid?' })).toHaveTextContent('Only the account owner can add or change them')
    expect(screen.queryByRole('link', { name: 'Open Payouts' })).toBeNull()
  })

  it('shows the address as text, with an email link and a Copy button', async () => {
    const { user } = await openHelp()
    expect(screen.getByText('partners@shazlo.store')).toBeVisible()
    expect(screen.getByRole('link', { name: 'Send an email' })).toHaveAttribute('href', 'mailto:partners@shazlo.store')
    await user.click(screen.getByRole('button', { name: 'Copy address' }))
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Address copied'))
    expect(await navigator.clipboard.readText()).toBe('partners@shazlo.store')
  })

  it('says how to copy the address by hand when the browser refuses', async () => {
    const { user } = await openHelp()
    const refused = vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(new Error('denied'))
    await user.click(screen.getByRole('button', { name: 'Copy address' }))
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Select the address and copy it'))
    refused.mockRestore()
  })
})
