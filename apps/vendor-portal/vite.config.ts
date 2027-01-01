import react from '@vitejs/plugin-react'
import { defineConfig, loadEnv } from 'vite'
import { demoOnlyWorker } from './src/security/demoOnlyWorker'
import { securityHeaders, PLACEHOLDER_API_ORIGIN } from './src/security/headers'

/** The API origin from VITE_VENDOR_API_URL; the local default keeps `npm run dev` working unconfigured. */
function apiOrigin(value: string | undefined, fallback: string): string {
  try {
    return new URL(value ?? '').origin
  } catch {
    return fallback
  }
}

// 5174 is the origin vendor-api's CORS_ALLOWED_ORIGINS expects in development, and the one the
// refresh cookie (SameSite=Strict) is happy with next to the API on localhost.
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), 'VITE_')
  // Demo mode: the mock API runs in a service worker (src/mocks). See .env.example.
  const demo = env.VITE_MOCK_API === 'on'
  // Opt-in, development only: VENDOR_API_PROXY_TARGET (for example http://localhost:8002) forwards the
  // API paths from this dev server, so the portal and the API share one origin. Hosted previews need
  // this because each preview host has its own access session, which a cross-origin fetch would not
  // carry. Set VITE_VENDOR_API_URL to the portal's own origin when using it. Not prefixed with VITE_,
  // so it never reaches the browser bundle. Read from the shell's environment, not from .env files.
  // VENDOR_DEV_ALLOWED_HOST names a preview host Vite's Host check should also accept; none by
  // default, which keeps the check's DNS-rebinding protection.
  const previewHost = process.env.VENDOR_DEV_ALLOWED_HOST
  const proxyTarget = process.env.VENDOR_API_PROXY_TARGET
  const proxy = proxyTarget
    ? Object.fromEntries(['/v1', '/.well-known'].map((path) => [path, { target: proxyTarget, xfwd: true }]))
    : undefined
  return {
    plugins: [react(), demoOnlyWorker(demo)],
    build: {
      // Never inline an asset as a data: URI: the policy does not allow data: sources.
      assetsInlineLimit: 0,
    },
    server: {
      port: 5174,
      strictPort: true,
      allowedHosts: previewHost ? [previewHost] : [],
      proxy,
      headers: securityHeaders({ apiOrigin: apiOrigin(env.VITE_VENDOR_API_URL, 'http://localhost:8002'), mode: 'development', demo }),
    },
    preview: {
      port: 5174,
      strictPort: true,
      // Vite would otherwise copy the dev server's proxy and allowed hosts here.
      proxy: {},
      allowedHosts: [],
      // `vite preview` serves the production build, so it gets the production policy (minus HSTS).
      headers: securityHeaders({ apiOrigin: apiOrigin(env.VITE_VENDOR_API_URL, PLACEHOLDER_API_ORIGIN), mode: 'preview', demo }),
    },
  }
})
