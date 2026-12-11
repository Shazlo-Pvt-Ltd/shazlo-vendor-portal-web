import { afterEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import BrandOnboarding from '../src/BrandOnboarding'
import CRMPanel from '../src/CRMPanel'
import { vendorPortalUrl } from '../src/config/vendorPortal'

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe('seller sign-up pages (legacy)', () => {
  it.each([['BrandOnboarding', BrandOnboarding], ['CRMPanel', CRMPanel]])(
    '%s has no form and sends nothing over the network', (_name, Page) => {
      const fetchSpy = vi.fn()
      vi.stubGlobal('fetch', fetchSpy)
      vi.stubEnv('VITE_VENDOR_PORTAL_URL', 'https://portal.example.test')
      const { container } = render(<Page />)
      expect(container.querySelector('form, input')).toBeNull()
      expect(screen.getByRole('link', { name: 'Go to the Vendor Portal' }).getAttribute('href')).toBe('https://portal.example.test/')
      expect(fetchSpy).not.toHaveBeenCalled()
    })

  it('shows no link when the portal address is not configured', () => {
    vi.stubEnv('VITE_VENDOR_PORTAL_URL', '')
    render(<BrandOnboarding />)
    expect(screen.queryByRole('link')).toBeNull()
  })
})

describe('vendorPortalUrl', () => {
  it.each([
    ['https://seller.example.test', 'https://seller.example.test/'],
    [' https://seller.example.test/app ', 'https://seller.example.test/app'],
    ['http://localhost:5173', 'http://localhost:5173/'],
    ['http://seller.example.test', null],
    ['http://192.168.31.12:8000', null],
    ['javascript:alert(1)', null],
    ['not a url', null],
    ['', null],
  ])('%j becomes %j', (value, expected) => {
    vi.stubEnv('VITE_VENDOR_PORTAL_URL', value)
    expect(vendorPortalUrl()).toBe(expected)
  })
})
