/**
 * The portal's security headers, defined once. `vercel.json` (production), the Vite dev and preview
 * servers and the tests all come from here, so they cannot drift apart.
 */

export type HeaderMode = 'production' | 'preview' | 'development'

/** Where signed image uploads go (connect-src) and where images are served from (img-src). */
export const CLOUDINARY_UPLOAD_ORIGIN = 'https://api.cloudinary.com'
export const CLOUDINARY_CDN_ORIGIN = 'https://res.cloudinary.com'

/** The seller API's production origin (issue 350): the committed `vercel.json` is written for it. The Vercel build writes the deployment's own. */
export const PRODUCTION_API_ORIGIN = 'https://vendor-api.shazlo.store'

export interface HeaderOptions {
  /** The vendor-api origin (`VITE_VENDOR_API_URL`). */
  apiOrigin: string
  mode: HeaderMode
  /** The dev server's origin, for its hot-reload socket. */
  devOrigin?: string
  /**
   * Demo mode (`VITE_MOCK_API=on`, dev and preview only): the mock service worker passes every
   * request it does not answer on with fetch(), which its own policy checks against connect-src,
   * so connect-src also allows the app itself, and Cross-Origin-Opener-Policy is left out (see
   * securityHeaders). Ignored in production.
   */
  demo?: boolean
}

/**
 * The Content-Security-Policy. Scripts only from the app itself, never inline and never `eval`;
 * network calls only to the API and the upload host; images only from the app, the Cloudinary CDN
 * and `blob:` (the local preview of a file being uploaded, created by the page itself);
 * nothing may frame the portal, embed objects or change `<base>`.
 *
 * Styles allow `'unsafe-inline'` because MUI's runtime (emotion) writes `<style>` tags. That cannot
 * run script. Replace it with a nonce if the host ever supports one.
 *
 * Development relaxes `script-src` for the React refresh preamble, which Vite injects inline, and
 * allows the hot-reload socket. Production and preview use the strict policy.
 */
export function contentSecurityPolicy(options: HeaderOptions): string {
  const dev = options.mode === 'development'
  const demo = options.demo === true && options.mode !== 'production'
  const devOrigin = options.devOrigin ?? 'http://localhost:5174'
  const directives: Array<[string, string[]]> = [
    ['default-src', ["'self'"]],
    ['script-src', dev ? ["'self'", "'unsafe-inline'"] : ["'self'"]],
    ['style-src', ["'self'", "'unsafe-inline'"]],
    // blob: is for the preview of a file the vendor just chose, made by the page itself.
    ['img-src', ["'self'", 'blob:', CLOUDINARY_CDN_ORIGIN]],
    ['font-src', ["'self'"]],
    [
      'connect-src',
      [...(demo ? ["'self'"] : []), options.apiOrigin, CLOUDINARY_UPLOAD_ORIGIN, ...(dev ? [devOrigin.replace(/^http/, 'ws'), devOrigin] : [])],
    ],
    ['frame-src', ["'none'"]],
    ['object-src', ["'none'"]],
    ['base-uri', ["'self'"]],
    ['form-action', ["'self'"]],
    ['frame-ancestors', ["'none'"]],
  ]
  if (options.mode === 'production') {
    directives.push(['upgrade-insecure-requests', []])
  }
  return directives.map(([name, values]) => [name, ...values].join(' ')).join('; ')
}

/** A restrictive Permissions-Policy: the portal needs none of these browser features. */
export const PERMISSIONS_POLICY = [
  'accelerometer',
  'autoplay',
  'camera',
  'clipboard-read',
  'display-capture',
  'geolocation',
  'gyroscope',
  'magnetometer',
  'microphone',
  'midi',
  'payment',
  'publickey-credentials-get',
  'usb',
]
  .map((feature) => `${feature}=()`)
  .join(', ')

export const HSTS = 'max-age=63072000; includeSubDomains'

/** Every header, by name. HSTS is for production only: preview and dev run over plain http. */
export function securityHeaders(options: HeaderOptions): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Security-Policy': contentSecurityPolicy(options),
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'X-Content-Type-Options': 'nosniff',
    // A page that opened this one keeps no handle to it. Framed modules and noopener links are unaffected.
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Permissions-Policy': PERMISSIONS_POLICY,
  }
  // The demo's servers only, which hold nothing but made-up data: with this header, Safari on a new
  // iOS simulator never activates the mock's service worker, and the portal stays blank (issue 494).
  if (options.demo === true && options.mode !== 'production') {
    delete headers['Cross-Origin-Opener-Policy']
  }
  if (options.mode === 'production') {
    headers['Strict-Transport-Security'] = HSTS
  }
  return headers
}

/** The `headers` block of `vercel.json`. */
export function vercelHeaders(apiOrigin: string) {
  return [
    {
      source: '/(.*)',
      headers: Object.entries(securityHeaders({ apiOrigin, mode: 'production' })).map(([key, value]) => ({ key, value })),
    },
  ]
}
