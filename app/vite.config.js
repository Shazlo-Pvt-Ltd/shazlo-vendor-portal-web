import { readFileSync } from 'node:fs'
import process from 'node:process'
import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'

// vercel.json is a fixed file, so it cannot follow VITE_API_URL: a host its Content-Security-Policy
// does not name would leave both public forms failing in every browser. Returns that problem, or null.
export function blockedApiUrl(value, vercelJson) {
  const address = String(value ?? '').trim()
  if (!address) return null // src/config/apiBase.js uses its default, which the policy names.
  const policy = vercelJson.headers.flatMap(({ headers }) => headers).find(({ key }) => key === 'Content-Security-Policy').value
  const allowed = policy.split(';').map((directive) => directive.trim().split(/\s+/)).find(([name]) => name === 'connect-src')
  const origin = URL.canParse(address) ? new URL(address).origin : address
  return allowed.includes(origin) ? null : `VITE_API_URL is ${origin}, which connect-src in app/vercel.json does not allow. Add it there.`
}

// https://vite.dev/config/
export default defineConfig(({ command, mode }) => {
  // Only Vercel sends the policy; a build anywhere else may use any address.
  if (command === 'build' && process.env.VERCEL) {
    const problem = blockedApiUrl(
      loadEnv(mode, import.meta.dirname).VITE_API_URL,
      JSON.parse(readFileSync(new URL('./vercel.json', import.meta.url), 'utf8')),
    )
    if (problem) throw new Error(problem)
  }
  return { plugins: [react()] }
})
