import { render, screen } from '@testing-library/react'
import { configureStore } from '@reduxjs/toolkit'
import { Provider } from 'react-redux'
import { describe, expect, it, vi } from 'vitest'
import App from '../src/App'
import reducer from '../src/state'

vi.mock('@vercel/analytics/react', () => ({ Analytics: () => null }))

// The whole app, at an address, as a returning visitor with `user` kept from an earlier visit.
function visit(url, user = null) {
  globalThis.jsdom.reconfigure({ url })
  const store = configureStore({ reducer, preloadedState: { ...reducer(undefined, { type: 'init' }), user } })
  return render(<Provider store={store}><App /></Provider>)
}

const portalLink = () => screen.getByRole('link', { name: 'Open Vendor Portal' })

describe('seller subdomain (#384)', () => {
  it.each(['/', '/seller', '/anything/else?x=1'])('shows the way to the Vendor Portal at %s, and no sign-up form', (path) => {
    const { container } = visit(`https://seller.shazlo.store${path}`)
    expect(portalLink().getAttribute('href')).toBe('https://vendors.shazlo.store')
    expect(screen.getByRole('heading', { name: 'Sell on Shazlo' })).toBeTruthy()
    expect(container.querySelectorAll('input, form')).toHaveLength(0)
    expect(fetch).not.toHaveBeenCalled()
  })

  // What the removed form persisted: whatever its server answered as `brand`.
  it.each([
    ['nothing (the answer had no brand)', undefined],
    ['a brand', { _id: '507f1f77bcf86cd799439011', brand_name: 'Kalki' }],
    ['an empty object', {}],
    ['a string', 'Kalki'],
    ['a number', 0],
    ['a list', []],
  ])('treats a returning visitor who has %s stored like anyone else', (_label, user) => {
    for (const path of ['/', '/seller']) {
      const view = visit(`https://seller.shazlo.store${path}`, user)
      expect(portalLink()).toBeTruthy()
      view.unmount()
    }
  })

  it('takes the portal address from VITE_PORTAL_URL', () => {
    vi.stubEnv('VITE_PORTAL_URL', 'https://portal.example.test/start')
    visit('https://seller.shazlo.store/')
    expect(portalLink().getAttribute('href')).toBe('https://portal.example.test/start')
  })

  it('does not print the stored account to the console', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    visit('https://seller.shazlo.store/', { email: 'kiran@example.test' })
    expect(JSON.stringify(log.mock.calls)).not.toContain('kiran@example.test')
  })
})

describe('crm subdomain (#384)', () => {
  it.each(['/', '/dashboard', '/no-such-page'])('says notifications cannot be sent at %s, and offers no form', (path) => {
    const { container } = visit(`https://crm.shazlo.store${path}`)
    expect(screen.getByText('Sending is not available here.')).toBeTruthy()
    expect(container.querySelectorAll('input, textarea, form, button')).toHaveLength(0)
    expect(fetch).not.toHaveBeenCalled()
  })

  // The old approval screen calls an API with no sign-in.
  it('has the approval screen on a dev server only', () => {
    vi.stubEnv('DEV', false)
    visit('https://crm.shazlo.store/admin')
    expect(screen.getByText('Sending is not available here.')).toBeTruthy()
    expect(window.location.pathname).toBe('/')
  })
})
