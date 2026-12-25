// @vitest-environment node
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

// Issue #326: what actually ships. A real production build of the module (`vite build`) and the
// vercel.json that the Vercel build writes, checked for the one shell origin they are built for.
// Slow: one build.
vi.setConfig({ testTimeout: 300_000, hookTimeout: 300_000 })

const root = fileURLToPath(new URL('../../', import.meta.url))
const SHELL = 'https://one.shazlo.store'
const API = 'https://vendor-admin-api.shazlo.store'
const temporary: string[] = []
afterAll(() => {
  for (const dir of temporary) rmSync(dir, { recursive: true, force: true })
})

const directives = (policy: string) => Object.fromEntries(policy.split('; ').map((d) => { const [name, ...values] = d.split(' '); return [name!, values] }))

/** Builds for production with these settings into a temporary folder; every file's text by path. */
async function buildWith(settings: Record<string, string>): Promise<Map<string, string>> {
  // As `npm run build` runs it: vitest's own NODE_ENV=test would make it a development bundle.
  const env = { ...settings, NODE_ENV: 'production' }
  const saved = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]))
  Object.assign(process.env, env)
  const outDir = mkdtempSync(join(tmpdir(), 'vendor-admin-build-'))
  temporary.push(outDir)
  try {
    await build({ root, configFile: join(root, 'vite.config.ts'), mode: 'production', logLevel: 'silent', build: { outDir, emptyOutDir: true } })
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
  const files = new Map<string, string>()
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) walk(path)
      else files.set(path.slice(outDir.length + 1).replaceAll('\\', '/'), /\.(png|woff2?|ttf|ico)$/.test(entry.name) ? '' : readFileSync(path, 'utf8'))
    }
  }
  walk(outDir)
  return files
}

describe('a production build', () => {
  let files: Map<string, string>
  let code: string
  beforeAll(async () => {
    files = await buildWith({ VITE_SHELL_ORIGIN: SHELL, VITE_VENDOR_API_URL: API })
    code = [...files.entries()].filter(([path]) => path.endsWith('.js')).map(([, text]) => text).join('\n')
  })

  it('builds the shell origin it was given into the bundle (__SHELL_ORIGIN__), and nothing from development', () => {
    // As a string literal (the minifier may write it with back-quotes).
    const literal = (origin: string) => new RegExp(`["'\`]${origin.replaceAll('.', '\\.')}["'\`]`)
    expect(code).toMatch(literal(SHELL))
    expect(code).toMatch(literal(API))
    // The shell's and the mock vendor-api's dev servers, and the protocol's development mode.
    expect(code).not.toContain('localhost:5192')
    expect(code).not.toContain('localhost:5194')
    expect(code).not.toContain('__SHELL_ORIGIN__')
  })

  it('ships no mock: no mock vendor-api, no mock token, no MSW', () => {
    expect(files.has('mockServiceWorker.js')).toBe(false)
    for (const marker of [/mockModuleToken/, /mock\.vendor-api\./, /setupWorker/, /mockServiceWorker/, /mock-vendor-api/]) expect(marker.test(code), String(marker)).toBe(false)
  })

  it('has no sign-in form and no inline script in its page, and sets no policy of its own there', () => {
    const html = files.get('index.html')!
    const scripts = html.match(/<script\b/gi) ?? []
    const external = html.match(/<script\b[^>]*\ssrc="\/assets\/[^"]+"[^>]*><\/script>/gi) ?? []
    expect(scripts.length).toBeGreaterThan(0)
    expect(external).toHaveLength(scripts.length)
    expect(html).not.toMatch(/<form|<input|type="password"/i)
    // frame-ancestors only works as a header; a meta policy or X-Frame-Options here would be ignored or conflict.
    expect(html).not.toMatch(/http-equiv/i)
  })

  it('never posts to any window with the "*" target origin', () => {
    // The message may itself be a call (two levels of brackets), or the origin may be an option.
    expect(code).not.toMatch(/\.postMessage\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*,\s*["'`]\*["'`]\s*\)/)
    expect(code).not.toMatch(/targetOrigin:\s*["'`]\*["'`]/)
  })

  it('ships the manifest the shell reads', () => {
    expect(JSON.parse(files.get('shazlo-module.json')!)).toMatchObject({ id: 'vendor-admin' })
  })
})

// scripts/write-vercel-headers.mjs, run as the Vercel build runs it (VERCEL=1), on a copy of the
// files it reads and writes, so the committed vercel.json is never touched.
describe('the vercel.json written for a deployment', () => {
  const copy = () => {
    const dir = mkdtempSync(join(tmpdir(), 'vendor-admin-vercel-'))
    temporary.push(dir)
    for (const file of ['package.json', 'vercel.json', 'scripts/write-vercel-headers.mjs', 'src/config/env.ts', 'src/security/headers.ts']) {
      mkdirSync(join(dir, file, '..'), { recursive: true })
      copyFileSync(join(root, file), join(dir, file))
    }
    return dir
  }
  const run = (dir: string, env: Record<string, string>) =>
    execFileSync(process.execPath, [join(dir, 'scripts/write-vercel-headers.mjs')], { cwd: dir, env: { PATH: process.env.PATH ?? '', SystemRoot: process.env.SystemRoot ?? '', VERCEL: '1', ...env }, stdio: 'pipe' })

  it('lets only the deployment’s shell frame the module, and sends no X-Frame-Options', () => {
    const dir = copy()
    run(dir, { VITE_SHELL_ORIGIN: SHELL, VITE_VENDOR_API_URL: API })
    const written = JSON.parse(readFileSync(join(dir, 'vercel.json'), 'utf8')) as { rewrites: unknown; headers: Array<{ source: string; headers: Array<{ key: string; value: string }> }> }
    const page = written.headers.find((rule) => rule.source === '/(.*)')!.headers
    const policy = page.find((h) => h.key === 'Content-Security-Policy')!.value
    expect(directives(policy)['frame-ancestors']).toEqual([SHELL])
    expect(directives(policy)['connect-src']).toEqual([API])
    expect(page.map((h) => h.key.toLowerCase())).not.toContain('x-frame-options')
    const manifest = written.headers.find((rule) => rule.source === '/shazlo-module.json')!.headers
    expect(manifest).toContainEqual({ key: 'Access-Control-Allow-Origin', value: SHELL })
    // The SPA rewrite is kept.
    expect(written.rewrites).toEqual(JSON.parse(readFileSync(join(root, 'vercel.json'), 'utf8')).rewrites)
  })

  it.each([
    ['without a shell origin', { VITE_VENDOR_API_URL: API }],
    ['with a wildcard', { VITE_SHELL_ORIGIN: 'https://*.shazlo.store', VITE_VENDOR_API_URL: API }],
    ['with plain http', { VITE_SHELL_ORIGIN: 'http://one.shazlo.store', VITE_VENDOR_API_URL: API }],
  ])('fails the Vercel build %s, and leaves vercel.json as it was', (_name, env) => {
    const dir = copy()
    const before = readFileSync(join(dir, 'vercel.json'), 'utf8')
    expect(() => run(dir, env)).toThrow()
    expect(readFileSync(join(dir, 'vercel.json'), 'utf8')).toBe(before)
  })

  it('is left alone off Vercel', () => {
    const dir = copy()
    writeFileSync(join(dir, 'vercel.json'), '{"marker":true}\n')
    execFileSync(process.execPath, [join(dir, 'scripts/write-vercel-headers.mjs')], { cwd: dir, env: { PATH: process.env.PATH ?? '', SystemRoot: process.env.SystemRoot ?? '' }, stdio: 'pipe' })
    expect(readFileSync(join(dir, 'vercel.json'), 'utf8')).toBe('{"marker":true}\n')
  })
})
