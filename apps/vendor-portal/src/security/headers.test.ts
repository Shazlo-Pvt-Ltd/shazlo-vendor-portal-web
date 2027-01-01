// @vitest-environment node
import { spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  CLOUDINARY_CDN_ORIGIN,
  CLOUDINARY_UPLOAD_ORIGIN,
  HSTS,
  PRODUCTION_API_ORIGIN,
  contentSecurityPolicy,
  securityHeaders,
  vercelHeaders,
} from './headers'

const portal = fileURLToPath(new URL('../../', import.meta.url))
const API = 'https://api.shazlo.test'

function directives(policy: string): Map<string, string[]> {
  return new Map(
    policy.split(';').map((part) => {
      const [name, ...values] = part.trim().split(/\s+/)
      return [name!, values] as [string, string[]]
    }),
  )
}

describe('the production Content-Security-Policy', () => {
  const policy = directives(contentSecurityPolicy({ apiOrigin: API, mode: 'production' }))

  it('allows scripts only from the app itself: no inline script, no eval', () => {
    expect(policy.get('default-src')).toEqual(["'self'"])
    expect(policy.get('script-src')).toEqual(["'self'"])
    expect(JSON.stringify([...policy])).not.toMatch(/unsafe-eval|wasm-unsafe-eval/)
    expect(policy.get('script-src')).not.toContain("'unsafe-inline'")
  })

  it('lets the page talk only to the API and the Cloudinary upload host', () => {
    expect(policy.get('connect-src')).toEqual([API, CLOUDINARY_UPLOAD_ORIGIN])
  })

  it('loads images only from the app, the Cloudinary CDN and blob: (the preview of a chosen file)', () => {
    expect(policy.get('img-src')).toEqual(["'self'", 'blob:', CLOUDINARY_CDN_ORIGIN])
  })

  it('forbids framing, plugins, a new <base> and form posts elsewhere', () => {
    expect(policy.get('frame-ancestors')).toEqual(["'none'"])
    expect(policy.get('frame-src')).toEqual(["'none'"])
    expect(policy.get('object-src')).toEqual(["'none'"])
    expect(policy.get('base-uri')).toEqual(["'self'"])
    expect(policy.get('form-action')).toEqual(["'self'"])
  })

  it('upgrades insecure requests and allows no wildcard or data: source', () => {
    expect(policy.has('upgrade-insecure-requests')).toBe(true)
    const text = contentSecurityPolicy({ apiOrigin: API, mode: 'production' })
    expect(text).not.toMatch(/\*|data:|http:/)
    // blob: is allowed for images only, never for scripts, frames or connections.
    expect(text.match(/blob:/g)).toHaveLength(1)
  })
})

describe('the web app and the demo service worker', () => {
  const policy = directives(contentSecurityPolicy({ apiOrigin: API, mode: 'production' }))

  it('needs no directive of its own for the manifest, its icons or a worker', () => {
    // manifest-src falls back to default-src, worker-src to script-src: both are the app itself.
    expect(policy.has('manifest-src')).toBe(false)
    expect(policy.has('worker-src')).toBe(false)
    expect(policy.get('default-src')).toEqual(["'self'"])
    expect(policy.get('script-src')).toEqual(["'self'"])
  })

  it('lets the demo worker fetch the app\'s own files, and changes nothing else', () => {
    // The mock service worker passes every request it does not answer on with fetch(), which its
    // own policy (these headers) checks against connect-src.
    const preview = directives(contentSecurityPolicy({ apiOrigin: API, mode: 'preview' }))
    const demo = directives(contentSecurityPolicy({ apiOrigin: API, mode: 'preview', demo: true }))
    expect(demo.get('connect-src')).toEqual(["'self'", API, CLOUDINARY_UPLOAD_ORIGIN])
    for (const [name, values] of preview) {
      if (name !== 'connect-src') expect(demo.get(name), name).toEqual(values)
    }
    expect(preview.get('connect-src')).not.toContain("'self'")
  })

  it('never relaxes production or the committed vercel.json for the demo', () => {
    expect(contentSecurityPolicy({ apiOrigin: API, mode: 'production', demo: true })).toBe(contentSecurityPolicy({ apiOrigin: API, mode: 'production' }))
    expect(JSON.stringify(vercelHeaders(PRODUCTION_API_ORIGIN))).not.toContain("connect-src 'self'")
  })
})

describe('the other headers', () => {
  const headers = securityHeaders({ apiOrigin: API, mode: 'production' })

  it('sets the referrer, content-type and permissions policies and HSTS', () => {
    expect(headers['Referrer-Policy']).toBe('strict-origin-when-cross-origin')
    expect(headers['X-Content-Type-Options']).toBe('nosniff')
    expect(headers['Strict-Transport-Security']).toBe(HSTS)
    expect(HSTS).toMatch(/max-age=\d{8,}/)
    for (const feature of ['camera', 'microphone', 'geolocation', 'payment']) {
      expect(headers['Permissions-Policy']).toContain(`${feature}=()`)
    }
  })

  it('leaves a page that opened it no handle, in every mode', () => {
    for (const mode of ['production', 'preview', 'development'] as const) {
      expect(securityHeaders({ apiOrigin: API, mode })['Cross-Origin-Opener-Policy']).toBe('same-origin')
    }
  })

  // Safari on a new iOS simulator never activates the mock's service worker for a page that sends
  // Cross-Origin-Opener-Policy, so the demo drew nothing there (#494).
  it('leaves the opener policy off the demo servers only', () => {
    for (const mode of ['preview', 'development'] as const) {
      const demo = securityHeaders({ apiOrigin: API, mode, demo: true })
      expect(demo).not.toHaveProperty('Cross-Origin-Opener-Policy')
      // Nothing else goes with it.
      expect(Object.keys(demo)).toEqual(Object.keys(securityHeaders({ apiOrigin: API, mode })).filter((name) => name !== 'Cross-Origin-Opener-Policy'))
    }
    expect(securityHeaders({ apiOrigin: API, mode: 'production', demo: true })['Cross-Origin-Opener-Policy']).toBe('same-origin')
  })

  it('leaves HSTS out of preview and development, which run over http', () => {
    expect(securityHeaders({ apiOrigin: API, mode: 'preview' })['Strict-Transport-Security']).toBeUndefined()
    expect(securityHeaders({ apiOrigin: API, mode: 'development' })['Strict-Transport-Security']).toBeUndefined()
  })

  it('keeps preview as strict as production, and relaxes only what dev needs', () => {
    const preview = directives(contentSecurityPolicy({ apiOrigin: API, mode: 'preview' }))
    expect(preview.get('script-src')).toEqual(["'self'"])
    const dev = directives(contentSecurityPolicy({ apiOrigin: API, mode: 'development' }))
    expect(dev.get('script-src')).toContain("'unsafe-inline'")
    expect(dev.get('connect-src')).toContain('ws://localhost:5174')
    expect(dev.get('frame-ancestors')).toEqual(["'none'"])
  })
})

describe('vercel.json', () => {
  const config = JSON.parse(readFileSync(join(portal, 'vercel.json'), 'utf8')) as {
    rewrites: unknown[]
    headers: unknown
  }

  it('carries exactly the production headers, for every path', () => {
    expect(config.headers).toEqual(vercelHeaders(PRODUCTION_API_ORIGIN))
  })

  it('names the real seller API (#350) and no placeholder', () => {
    expect(PRODUCTION_API_ORIGIN).toBe('https://vendor-api.shazlo.store')
    expect(JSON.stringify(config)).toContain('connect-src https://vendor-api.shazlo.store https://api.cloudinary.com;')
    expect(JSON.stringify(config)).not.toMatch(/example\.(com|test)|localhost/)
  })

  it('still rewrites every path to the single page', () => {
    expect(config.rewrites).toEqual([{ source: '/(.*)', destination: '/index.html' }])
  })
})

describe('the Vercel prebuild step', () => {
  function inTemporaryCopy(run: (dir: string) => void) {
    const dir = mkdtempSync(join(tmpdir(), 'portal-headers-'))
    try {
      mkdirSync(join(dir, 'scripts'))
      mkdirSync(join(dir, 'src/security'), { recursive: true })
      mkdirSync(join(dir, 'src/config'), { recursive: true })
      cpSync(join(portal, 'scripts/write-vercel-headers.mjs'), join(dir, 'scripts/write-vercel-headers.mjs'))
      cpSync(join(portal, 'src/security/headers.ts'), join(dir, 'src/security/headers.ts'))
      cpSync(join(portal, 'src/config/env.ts'), join(dir, 'src/config/env.ts'))
      cpSync(join(portal, 'vercel.json'), join(dir, 'vercel.json'))
      writeFileSync(join(dir, 'package.json'), '{"type":"module"}')
      run(dir)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
  const run = (dir: string, env: Record<string, string>) =>
    spawnSync(process.execPath, [join(dir, 'scripts/write-vercel-headers.mjs')], {
      env: { PATH: process.env.PATH ?? '', ...env },
      encoding: 'utf8',
    })

  it('does nothing outside Vercel', () => {
    inTemporaryCopy((dir) => {
      const before = readFileSync(join(dir, 'vercel.json'), 'utf8')
      expect(run(dir, { VITE_VENDOR_API_URL: 'https://api.real.test' }).status).toBe(0)
      expect(readFileSync(join(dir, 'vercel.json'), 'utf8')).toBe(before)
    })
  })

  it('on Vercel, puts the real API origin in connect-src and nothing else changes', () => {
    inTemporaryCopy((dir) => {
      expect(run(dir, { VERCEL: '1', VITE_VENDOR_API_URL: 'https://api.real.test' }).status).toBe(0)
      const written = JSON.parse(readFileSync(join(dir, 'vercel.json'), 'utf8')) as { headers: unknown; rewrites: unknown }
      expect(written.headers).toEqual(vercelHeaders('https://api.real.test'))
      expect(JSON.stringify(written.headers)).not.toContain(PRODUCTION_API_ORIGIN)
    })
  })

  it.each(['', 'http://api.real.test', 'https://user:pw@api.real.test', 'https://api.real.test/v1', 'nonsense'])(
    'on Vercel, fails the build for VITE_VENDOR_API_URL=%j',
    (value) => {
      inTemporaryCopy((dir) => {
        const result = run(dir, { VERCEL: '1', VITE_VENDOR_API_URL: value })
        expect(result.status).toBe(1)
        expect(result.stderr).not.toContain('pw')
      })
    },
  )

  // The URL parser takes `;` in a host, and the origin goes into connect-src, where it would start a
  // directive of its own.
  it.each(['https://api.real.test;script-src', "https://api.real.test;connect-src'self'", 'https://a,b.real.test', 'https://[::1]'])(
    'on Vercel, fails the build, and leaves vercel.json alone, for a host that could inject a CSP directive: %j',
    (value) => {
      inTemporaryCopy((dir) => {
        const before = readFileSync(join(dir, 'vercel.json'), 'utf8')
        const result = run(dir, { VERCEL: '1', VITE_VENDOR_API_URL: value })
        expect(result.status).toBe(1)
        expect(result.stderr).toContain('letters, digits, dots and hyphens')
        expect(readFileSync(join(dir, 'vercel.json'), 'utf8')).toBe(before)
      })
    },
  )

  it('is wired as the build\'s prebuild step', () => {
    const scripts = (JSON.parse(readFileSync(join(portal, 'package.json'), 'utf8')) as { scripts: Record<string, string> }).scripts
    expect(scripts.prebuild).toBe('node scripts/write-vercel-headers.mjs')
  })
})
