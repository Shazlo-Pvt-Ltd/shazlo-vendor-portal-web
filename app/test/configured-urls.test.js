import { describe, expect, it, vi } from 'vitest'
import { adminApiUrl } from '../src/config/adminApi'
import { portalUrl } from '../src/config/portalUrl'

describe('Vendor Portal address', () => {
  it.each([
    ['https://portal.example.test', 'https://portal.example.test'],
    ['  https://portal.example.test/start  ', 'https://portal.example.test/start'],
    ['HTTPS://portal.example.test', 'HTTPS://portal.example.test'],
  ])('uses the https value %j', (value, expected) => {
    vi.stubEnv('VITE_PORTAL_URL', value)
    expect(portalUrl()).toBe(expected)
  })

  it.each([
    undefined, '', '   ', 'portal.example.test', '//portal.example.test', '/portal', 'https:', 'https://', 'https:portal.example.test',
    'http://portal.example.test', 'javascript:alert(1)', 'data:text/html,x', 'ftp://portal.example.test',
    'https://exa mple.test', 'https://vendors.shazlo.store@evil.example.test',
  ])('falls back to the live portal for %j', (value) => {
    vi.stubEnv('VITE_PORTAL_URL', value)
    expect(portalUrl()).toBe('https://vendors.shazlo.store')
  })
})

describe('legacy admin API address', () => {
  it.each([undefined, '', '  ', '/'])('has no default: %j sends nothing', (value) => {
    vi.stubEnv('VITE_ADMIN_API_URL', value)
    expect(() => adminApiUrl('/api/admin/sellers')).toThrow('VITE_ADMIN_API_URL')
  })

  it('joins the configured host and the path with one slash', () => {
    vi.stubEnv('VITE_ADMIN_API_URL', ' https://admin.example.test// ')
    expect(adminApiUrl('/api/admin/sellers')).toBe('https://admin.example.test/api/admin/sellers')
    expect(adminApiUrl('api/upload/images')).toBe('https://admin.example.test/api/upload/images')
  })

  it('takes a clear-text address on a dev server', () => {
    const local = ['http', '//localhost:5000'].join(':')
    vi.stubEnv('VITE_ADMIN_API_URL', local)
    expect(adminApiUrl('/api/admin/sellers')).toBe(`${local}/api/admin/sellers`)
  })

  it('sends nothing from a production build, whatever the address', () => {
    vi.stubEnv('VITE_ADMIN_API_URL', 'https://admin.example.test')
    vi.stubEnv('DEV', false)
    expect(() => adminApiUrl('/api/admin/sellers')).toThrow('dev server only')
  })
})
