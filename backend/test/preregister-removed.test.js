import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { createApp } from '../app.js'
import { rateLimitOptions } from '../lib/rateLimits.js'

// The pre-registration router was never mounted, could not work (its /stats and /confirm called
// model methods that did not exist) and would have been unsafe if mounted: /stats had no auth and
// /check/:email told anyone who had registered. It was removed (#385); these tests keep it gone.

const backend = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
// Top-level folders that hold no application code: the tests themselves and coverage output.
// Dependencies (node_modules) and hidden folders are skipped at any depth.
const NOT_SOURCE = new Set(['test', 'coverage'])
const SOURCE_FILE = /\.[cm]?js$/

// Every module of the backend, in any folder, so a copy restored somewhere new is still seen.
function sourceFiles(root = backend, top = true) {
  const files = []
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const file = path.join(root, entry.name)
    if (entry.isDirectory()) {
      const skip = entry.name === 'node_modules' || entry.name.startsWith('.') || (top && NOT_SOURCE.has(entry.name))
      if (!skip) files.push(...sourceFiles(file, false))
    } else if (entry.isFile() && SOURCE_FILE.test(entry.name)) {
      files.push(file)
    }
  }
  return files
}

const relative = (root, files) => files.map((file) => path.relative(root, file).replaceAll('\\', '/')).sort()

const PATHS = [
  ['POST', '/api/preregister/register'],
  ['GET', '/api/preregister/check/asha%40example.com'],
  ['GET', '/api/preregister/confirm/some-token'],
  ['GET', '/api/preregister/stats'],
]

async function statusOf(application, method, url) {
  const server = application.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${url}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: method === 'POST' ? JSON.stringify({ email: 'asha@example.com', name: 'Asha' }) : undefined,
    })
    return response.status
  } finally {
    await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
  }
}

describe('pre-registration router removed (#385)', () => {
  it.each(['routes/preRegister.js', 'models/PreRegister.js'])('%s no longer exists', (file) => {
    expect(existsSync(path.join(backend, file))).toBe(false)
  })

  it('no backend source file refers to pre-registration', () => {
    const files = sourceFiles()
    // The scan must see the real routes; an empty list would pass for the wrong reason.
    expect(relative(backend, files)).toEqual(
      expect.arrayContaining(['app.js', 'routes/waitlist.js', 'routes/brand.js', 'lib/rateLimits.js']),
    )
    const offenders = files.filter((file) => /pre-?regist/i.test(readFileSync(file, 'utf8')))
    expect(relative(backend, offenders)).toEqual([])
  })

  it('the scan reaches every source file, in any folder and with any module extension', () => {
    // A copy of the router restored into a new folder (services/, middleware/) or as .mjs/.cjs
    // would otherwise slip past the scan above.
    const root = mkdtempSync(path.join(tmpdir(), 'preregister-scan-'))
    try {
      const sources = ['app.js', 'server.js', 'routes/brand.js', 'services/signup.js', 'middleware/test/pre.js',
        'models/Signup.mjs', 'lib/old.cjs']
      const ignored = ['node_modules/pkg/index.js', 'lib/node_modules/pkg/index.js', 'test/app.test.js',
        'coverage/lcov-report/prettify.js', '.cache/x.js', 'README.md']
      for (const file of [...sources, ...ignored]) {
        mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
        writeFileSync(path.join(root, file), '')
      }
      expect(relative(root, sourceFiles(root))).toEqual([...sources].sort())
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('no longer depends on express-validator, which only that router used', () => {
    const manifest = JSON.parse(readFileSync(path.join(backend, 'package.json'), 'utf8'))
    const lock = JSON.parse(readFileSync(path.join(backend, 'package-lock.json'), 'utf8'))
    expect({ ...manifest.dependencies, ...manifest.devDependencies }).not.toHaveProperty('express-validator')
    expect(lock.packages['']).not.toHaveProperty(['dependencies', 'express-validator'])
    expect(Object.keys(lock.packages).filter((name) => /(^|\/)(express-)?validator$/.test(name))).toEqual([])
  })

  it.each(['preRegistration', 'lookup'])('has no %s rate-limit class, which only that router used', (kind) => {
    expect(() => rateLimitOptions(kind)).toThrow(`Unknown rate limit class: ${kind}`)
  })

  it.each([
    ['the default application', {}],
    ['the application with the legacy admin routes', { LEGACY_ADMIN_ENABLED: 'true', CORS_ORIGIN: 'http://localhost:5173' }],
  ])('%s answers 404 on every pre-registration path', async (_name, env) => {
    const application = createApp({ env })
    for (const [method, url] of PATHS) {
      expect([method, url, await statusOf(application, method, url)]).toEqual([method, url, 404])
    }
  })
})
