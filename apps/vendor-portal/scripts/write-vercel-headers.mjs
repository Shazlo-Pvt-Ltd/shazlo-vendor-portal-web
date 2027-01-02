// Runs before `vite build` (npm "prebuild"). On Vercel it rewrites the headers in vercel.json so the
// Content-Security-Policy names this deployment's real API origin (VITE_VENDOR_API_URL). Anywhere
// else (a laptop, CI) it changes nothing, so a local build never dirties the committed file; with
// --production it writes that file, for the approved production API name (#350).
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { readEnv } from '../src/config/env.ts'
import { PRODUCTION_API_ORIGIN, vercelHeaders } from '../src/security/headers.ts'

const committed = process.argv.includes('--production')
if (!process.env.VERCEL && !committed) {
  console.log('write-vercel-headers: not on Vercel, vercel.json left as it is.')
  process.exit(0)
}

// The same check the page runs when it starts, for a production build: VITE_VENDOR_API_URL must be a
// plain https origin (for example https://vendor-api.shazlo.store) whose host cannot carry anything
// into the policy. The problems never repeat the value.
let origin = PRODUCTION_API_ORIGIN
if (!committed) {
  const settings = readEnv({ VITE_VENDOR_API_URL: process.env.VITE_VENDOR_API_URL, VITE_MOCK_API: process.env.VITE_MOCK_API }, { dev: false })
  if (!settings.ok) {
    console.error(`write-vercel-headers: the portal is not set up correctly:\n- ${settings.problems.join('\n- ')}`)
    process.exit(1)
  }
  origin = settings.env.apiUrl
}

const file = fileURLToPath(new URL('../vercel.json', import.meta.url))
const config = JSON.parse(readFileSync(file, 'utf8'))
config.headers = vercelHeaders(origin)
writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`)
console.log(`write-vercel-headers: connect-src now allows ${origin}.`)
