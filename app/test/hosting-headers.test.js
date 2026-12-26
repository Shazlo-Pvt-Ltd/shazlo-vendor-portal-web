import { describe, expect, it } from 'vitest'
import config from '../vercel.json'
import indexHtml from '../index.html?raw'
import { apiUrl } from '../src/config/apiBase'
import { blockedApiUrl } from '../vite.config'

const headersFor = (path) => Object.fromEntries(
  (config.headers ?? [])
    .filter(({ source }) => new RegExp(`^${source}$`).test(path))
    .flatMap(({ headers }) => headers.map(({ key, value }) => [key.toLowerCase(), value])),
)
const policy = Object.fromEntries(headersFor('/')['content-security-policy'].split(';').map((directive) => {
  const [name, ...sources] = directive.trim().split(/\s+/)
  return [name, sources]
}))

describe('vercel.json', () => {
  it.each(['/', '/swipe', '/assets/index-abc123.js', '/main-logo.png'])('sends the security headers on %s', (path) => {
    const headers = headersFor(path)
    expect(headers['x-content-type-options']).toBe('nosniff')
    expect(headers['referrer-policy']).toBe('strict-origin-when-cross-origin')
    expect(headers['x-frame-options']).toBe('DENY')
    expect(headers['permissions-policy']).toMatch(/camera=\(\)/)
    expect(headers['permissions-policy']).toMatch(/microphone=\(\)/)
    expect(headers['permissions-policy']).toMatch(/geolocation=\(\)/)
    expect(headers['content-security-policy']).toBeTruthy()
  })

  it('keeps the single-page rewrite', () => {
    expect(config.rewrites).toEqual([{ source: '/(.*)', destination: '/' }])
  })
})

describe('Content-Security-Policy', () => {
  it('runs only the site\'s own script files and the Google tag', () => {
    expect(policy['default-src']).toEqual(["'self'"])
    expect(policy['script-src']).toEqual(["'self'", 'https://www.googletagmanager.com'])
    expect(policy['base-uri']).toEqual(["'self'"])
    expect(policy['object-src']).toEqual(["'none'"])
    expect(policy['frame-ancestors']).toEqual(["'none'"])
    expect(policy['form-action']).toEqual(["'self'"])
  })

  it('sends data to named hosts only', () => {
    expect(policy['connect-src']).not.toEqual(expect.arrayContaining([expect.stringMatching(/^(\*|https?:|https?:\/\/\*)$/)]))
  })

  it('allows what index.html loads, and index.html has no inline script', () => {
    const page = new DOMParser().parseFromString(indexHtml, 'text/html')
    for (const script of page.scripts) {
      expect(script.textContent.trim()).toBe('')
      const source = script.getAttribute('src')
      expect(source.startsWith('/') || policy['script-src'].includes(new URL(source).origin)).toBe(true)
    }
    for (const link of page.querySelectorAll('link[rel=stylesheet]')) {
      expect(policy['style-src']).toContain(new URL(link.getAttribute('href')).origin)
    }
  })

  it('lets the Google tag report to the addresses it uses', () => {
    // The wildcard does not cover analytics.google.com itself.
    expect(policy['connect-src']).toEqual(expect.arrayContaining([
      'https://www.googletagmanager.com', 'https://*.google-analytics.com', 'https://analytics.google.com', 'https://*.analytics.google.com',
    ]))
  })

  it('allows every API and frame address in the source', () => {
    const sources = import.meta.glob('../src/{api,config,v2_components}/*.{js,jsx}', { query: '?raw', import: 'default', eager: true })
    const code = Object.values(sources).join('\n')
    expect(code).toContain('https://api.shazlo.store')
    expect(policy['connect-src']).toContain('https://api.shazlo.store')
    expect(policy['connect-src']).toContain(new URL(apiUrl('/')).origin)
    expect(code).toContain('https://docs.google.com/forms/')
    expect(policy['frame-src']).toEqual(['https://docs.google.com'])
  })
})

describe('a build for Vercel with another VITE_API_URL', () => {
  it.each([undefined, '', '  ', 'https://shazlo-waitlist-gtge.onrender.com', 'https://shazlo-waitlist-gtge.onrender.com//api'])('takes %j', (value) => {
    expect(blockedApiUrl(value, config)).toBeNull()
  })

  it.each(['https://other.example.test', 'http://shazlo-waitlist-gtge.onrender.com', 'http://localhost:5000', 'shazlo-waitlist-gtge.onrender.com', "'self'x"])(
    'stops on %s, which the policy would block', (value) => {
      expect(blockedApiUrl(value, config)).toMatch(/connect-src in app\/vercel\.json/)
    })
})
