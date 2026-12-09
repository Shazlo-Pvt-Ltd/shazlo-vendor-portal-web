import { describe, expect, it } from 'vitest'
import config from '../vercel.json'

// The site loads Spline scenes, three.js, Vercel Analytics and Cloudinary images, so it has no
// Content-Security-Policy yet: a wrong one would break it, and it needs checking against a
// production build first. These headers restrict nothing the site uses.

const headersFor = (path) => Object.fromEntries(
  (config.headers ?? [])
    .filter(({ source }) => new RegExp(`^${source}$`).test(path))
    .flatMap(({ headers }) => headers.map(({ key, value }) => [key.toLowerCase(), value])),
)

describe('vercel.json', () => {
  it.each(['/', '/swipe', '/assets/index-abc123.js', '/main-logo.png'])('sends the security headers on %s', (path) => {
    const headers = headersFor(path)
    expect(headers['x-content-type-options']).toBe('nosniff')
    expect(headers['referrer-policy']).toBe('strict-origin-when-cross-origin')
    expect(headers['x-frame-options']).toBe('DENY')
    expect(headers['permissions-policy']).toMatch(/camera=\(\)/)
    expect(headers['permissions-policy']).toMatch(/microphone=\(\)/)
    expect(headers['permissions-policy']).toMatch(/geolocation=\(\)/)
  })

  it('adds no Content-Security-Policy that has not been checked against a production build', () => {
    expect(headersFor('/')['content-security-policy']).toBeUndefined()
  })

  it('keeps the single-page rewrite', () => {
    expect(config.rewrites).toEqual([{ source: '/(.*)', destination: '/' }])
  })
})
