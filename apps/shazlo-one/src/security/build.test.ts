// @vitest-environment node
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'
import { afterAll, describe, expect, it, vi } from 'vitest'

// Real production builds of the shell (`vite build`), checked file by file. Slow: a few builds.
vi.setConfig({ testTimeout: 300_000 })

const root = fileURLToPath(new URL('../../', import.meta.url))
const outDirs: string[] = []
// Removing several builds takes longer than the default 10 seconds on a busy machine.
afterAll(() => {
  for (const dir of outDirs) rmSync(dir, { recursive: true, force: true })
}, 120_000)

/** Builds with these settings into a temporary folder and returns every file's text by path. */
async function buildWith(settings: Record<string, string | undefined>): Promise<Map<string, string>> {
  // As `npm run build` runs it: vitest's own NODE_ENV=test would make it a development bundle.
  const env = { ...settings, NODE_ENV: 'production' }
  const saved = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]))
  Object.assign(process.env, env)
  for (const [key, value] of Object.entries(env)) if (value === undefined) delete process.env[key]
  const outDir = mkdtempSync(join(tmpdir(), 'shazlo-one-build-'))
  outDirs.push(outDir)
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
    for (const name of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, name.name)
      if (name.isDirectory()) walk(path)
      else files.set(path.slice(outDir.length + 1).replaceAll('\\', '/'), /\.(png|woff2?|ttf|ico)$/.test(name.name) ? '' : readFileSync(path, 'utf8'))
    }
  }
  walk(outDir)
  return files
}

/**
 * Every `<script>` element of a page: its start tag and the text it holds. A small scan rather than a
 * regular expression: browsers end a script at `</script` followed by whitespace, `/` or `>`, and accept
 * anything up to the next `>` (`</script\t\n bar>`), which a pattern for the end tag easily misses. A
 * script with no end tag holds the rest of the page; a start tag with no `>` is the rest of the page.
 */
function scriptElements(html: string): Array<{ tag: string; body: string }> {
  const lower = html.toLowerCase()
  const isBoundary = (char: string | undefined) => char === undefined || char === '/' || char === '>' || char.trim() === ''
  const found: Array<{ tag: string; body: string }> = []
  let at = 0
  for (;;) {
    const start = lower.indexOf('<script', at)
    if (start === -1) return found
    if (!isBoundary(lower[start + 7])) {
      at = start + 7
      continue
    }
    const tagEnd = lower.indexOf('>', start)
    if (tagEnd === -1) {
      found.push({ tag: html.slice(start), body: html.slice(start) })
      return found
    }
    let close = lower.indexOf('</script', tagEnd)
    while (close !== -1 && !isBoundary(lower[close + 8])) close = lower.indexOf('</script', close + 8)
    if (close === -1) {
      found.push({ tag: html.slice(start, tagEnd + 1), body: html.slice(tagEnd + 1) })
      return found
    }
    found.push({ tag: html.slice(start, tagEnd + 1), body: html.slice(tagEnd + 1, close) })
    at = close + 8
  }
}

describe('the script scan the build checks use', () => {
  it('finds external and inline scripts, whatever the end tag looks like', () => {
    expect(scriptElements('<script type="module" src="/a.js"></script>')).toEqual([{ tag: '<script type="module" src="/a.js">', body: '' }])
    expect(scriptElements('<SCRIPT>alert(1)</script\t\n bar>')).toEqual([{ tag: '<SCRIPT>', body: 'alert(1)' }])
    expect(scriptElements('<script>a()</scriptx>b()</script >')).toEqual([{ tag: '<script>', body: 'a()</scriptx>b()' }])
    expect(scriptElements('<script src="/a.js"></script><script\n>x()</script>')).toEqual([
      { tag: '<script src="/a.js">', body: '' },
      { tag: '<script\n>', body: 'x()' },
    ])
  })

  it('treats an unclosed script as holding the rest of the page, and skips look-alike tags', () => {
    expect(scriptElements('<script>x()')).toEqual([{ tag: '<script>', body: 'x()' }])
    expect(scriptElements('<script src="/a.js"')[0]!.body).not.toBe('')
    expect(scriptElements('<scripts></scripts>')).toEqual([])
  })
})

const PRODUCTION = { VITE_IDENTITY_API_URL: 'https://identity.example.com', VITE_SHELL_REGISTRY: 'registry/example.production.json', VITE_MOCK_API: undefined }
// What only the browser mock carries: the demo accounts' passwords, MSW and its service worker.
const MOCK_MARKERS = [/shazlo-one-2026/, /welcome-sneha-01/, /mockServiceWorker/, /setupWorker/, /\bmsw\b/i, /shazloOneResetDemo/]

describe('a production build', () => {
  let files: Map<string, string>

  it('builds with the production settings', async () => {
    files = await buildWith(PRODUCTION)
    expect(files.has('index.html')).toBe(true)
  })

  it('ships no mock, no demo password and no mock service worker', () => {
    expect(files.has('mockServiceWorker.js')).toBe(false)
    for (const [path, text] of files) for (const marker of MOCK_MARKERS) expect(marker.test(text), `${path} matches ${marker}`).toBe(false)
  })

  it('has no inline script, no inline handler and no javascript: URL in its page', () => {
    const html = files.get('index.html')!
    const scripts = scriptElements(html)
    expect(scripts.length).toBeGreaterThan(0)
    for (const { tag, body } of scripts) {
      expect(tag).toMatch(/\ssrc=/i)
      expect(body.trim()).toBe('')
    }
    expect(html).not.toMatch(/\son[a-z]+\s*=/i)
    expect(html).not.toMatch(/javascript:/i)
  })

  it('inlines no asset as a data: URI, which the policy would block', () => {
    for (const [path, text] of files) if (path.endsWith('.css')) expect(text, path).not.toMatch(/url\(\s*["']?data:/i)
  })

  it('builds the registry it was given into the bundle, and nothing from development', () => {
    const code = [...files.entries()].filter(([path]) => path.endsWith('.js')).map(([, text]) => text).join('\n')
    expect(code).toContain('https://vendor-admin.example.com/')
    expect(code).not.toContain('http://localhost:5193')
  })
})

describe('a demo build', () => {
  it('carries the mock and its worker only when asked for by name (VITE_MOCK_API=on)', async () => {
    const files = await buildWith({ ...PRODUCTION, VITE_IDENTITY_API_URL: undefined, VITE_MOCK_API: 'on' })
    expect(files.has('mockServiceWorker.js')).toBe(true)
    const code = [...files.values()].join('\n')
    expect(code).toMatch(/setupWorker|shazloOneResetDemo/)
    // Even the demo writes no mock token to storage: that is for the dev server only.
    expect(code).not.toContain('shazlo.one.mock-identity.v1')
  })
})

// #350: the deployment that will go live, built with the committed production registry and the
// approved identity-api host: nothing of it may name a placeholder or a developer's machine.
describe('the production deployment (registry/production.json)', () => {
  const LIVE = { VITE_IDENTITY_API_URL: 'https://identity.shazlo.store', VITE_SHELL_REGISTRY: 'registry/production.json' }
  const repo = join(root, '../..')

  const policyOf = (headers: Array<{ key: string; value: string }>) =>
    Object.fromEntries(headers.find((h) => h.key === 'Content-Security-Policy')!.value.split('; ').map((d) => { const [name, ...values] = d.split(' '); return [name!, values] }))

  /** scripts/write-vercel-headers.mjs as the Vercel build runs it, on a copy of what it reads and writes. */
  function vercelBuildHeaders(env: Record<string, string>, args: string[] = []) {
    const copy = mkdtempSync(join(tmpdir(), 'shazlo-one-headers-'))
    outDirs.push(copy)
    const app = join(copy, 'apps/shazlo-one')
    for (const file of ['package.json', 'vercel.json', 'scripts/write-vercel-headers.mjs', 'src/config/env.ts', 'src/security/headers.ts', 'registry/production.json']) {
      mkdirSync(join(app, file, '..'), { recursive: true })
      cpSync(join(root, file), join(app, file))
    }
    mkdirSync(join(copy, 'packages/shell-protocol/src'), { recursive: true })
    cpSync(join(repo, 'packages/shell-protocol/src/registry.ts'), join(copy, 'packages/shell-protocol/src/registry.ts'))
    // The script's only package import (zod, through the registry parser).
    cpSync(join(repo, 'node_modules/zod'), join(copy, 'node_modules/zod'), { recursive: true })
    writeFileSync(join(copy, 'packages/shell-protocol/package.json'), '{"type":"module"}')
    writeFileSync(join(app, 'vercel.json'), '{ "rewrites": [] }\n')
    execFileSync(process.execPath, [join(app, 'scripts/write-vercel-headers.mjs'), ...args], { cwd: app, env: { PATH: process.env.PATH ?? '', SystemRoot: process.env.SystemRoot ?? '', ...env }, stdio: 'pipe' })
    return (JSON.parse(readFileSync(join(app, 'vercel.json'), 'utf8')) as { headers: Array<{ headers: Array<{ key: string; value: string }> }> }).headers
  }

  it('gets a Content-Security-Policy that frames and calls only the real origins', () => {
    const headers = vercelBuildHeaders({ VERCEL: '1', ...LIVE })
    const policy = policyOf(headers[0]!.headers)
    expect(policy['frame-src']).toEqual(['https://vendors.shazlo.store'])
    expect(policy['connect-src']).toEqual(['https://identity.shazlo.store', 'https://vendors.shazlo.store', 'https://vendor-admin-api.shazlo.store'])
    expect(JSON.stringify(policy)).not.toMatch(/example\.(com|test)|localhost|http:|\*/)
  })

  it('is what `npm run headers:production` commits', () => {
    const committed = (JSON.parse(readFileSync(join(root, 'vercel.json'), 'utf8')) as { headers: unknown }).headers
    expect(vercelBuildHeaders({}, ['--production'])).toEqual(committed)
  })

  it('builds the real module into the bundle, and no placeholder', async () => {
    const files = await buildWith({ ...LIVE, VITE_MOCK_API: undefined })
    const code = [...files.entries()].filter(([path]) => path.endsWith('.js')).map(([, text]) => text).join('\n')
    const [module] = JSON.parse(readFileSync(join(root, 'registry/production.json'), 'utf8')) as Array<{ url: string; summaryUrl: string }>
    expect(code).toContain(module!.url)
    expect(code).toContain(module!.summaryUrl)
    expect(code).not.toMatch(/(vendor-admin|vendor-admin-api|identity|one)\.example\.com|localhost:519/)
  })
})

describe('a production build that is not set up', () => {
  it.each([
    ['without identity-api’s origin', { ...PRODUCTION, VITE_IDENTITY_API_URL: undefined }, /VITE_IDENTITY_API_URL is not set/],
    ['with an http origin', { ...PRODUCTION, VITE_IDENTITY_API_URL: 'http://identity.example.com' }, /must use https/],
    ['with a host that could inject a CSP directive', { ...PRODUCTION, VITE_IDENTITY_API_URL: 'https://identity.example.com;script-src' }, /letters, digits, dots and hyphens/],
    ['with an unknown mock setting', { ...PRODUCTION, VITE_MOCK_API: 'true' }, /VITE_MOCK_API must be/],
    ['without a registry', { ...PRODUCTION, VITE_SHELL_REGISTRY: undefined }, /VITE_SHELL_REGISTRY/],
    ['with the development registry (plain http)', { ...PRODUCTION, VITE_SHELL_REGISTRY: 'registry/development.json' }, /must be https outside development/],
  ])('fails %s', async (_name, env, message) => {
    await expect(buildWith(env)).rejects.toThrow(message)
  })

  it('wrote nothing', () => {
    expect(existsSync(join(root, 'dist', 'mockServiceWorker.js'))).toBe(false)
  })
})
