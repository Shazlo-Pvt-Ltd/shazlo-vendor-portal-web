import { readFileSync, readdirSync } from 'node:fs'
import { builtinModules } from 'node:module'
import { join, resolve } from 'node:path'
import { URL, fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// The legacy app and backend once listed server packages that nothing imported (cloudinary and multer
// in app/, jsonwebtoken and bcryptjs in backend/, #386). Vite never bundled them, but each was still
// installed, scanned and bumped by Dependabot. These checks fail when a runtime dependency is declared
// that neither the code imports nor an imported package needs as a peer.
const root = fileURLToPath(new URL('../../', import.meta.url))
const readJson = (path) => JSON.parse(readFileSync(resolve(root, path), 'utf8'))

// Client-side packages in app/ that nothing imports either. They are outside #386 (which is about
// server packages) and are listed so this check can guard everything else; the last test fails once
// one of them is imported or removed, so the list only shrinks.
const KNOWN_UNUSED = {
  app: ['@splinetool/react-spline', '@splinetool/runtime', 'react-intersection-observer', 'react-zoom-pan-pinch'],
  backend: [],
}

const SOURCE = /\.(?:m|c)?[jt]sx?$/
const SKIPPED_DIRS = new Set(['node_modules', 'dist', 'build', 'coverage', 'test', 'public'])

// Runtime code only: tests and fixtures may not keep a runtime dependency alive.
function sourceFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name.startsWith('.')) return []
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return SKIPPED_DIRS.has(entry.name) ? [] : sourceFiles(path)
    return SOURCE.test(entry.name) && !/\.test\.[^.]+$/.test(entry.name) ? [path] : []
  })
}

const builtins = new Set(builtinModules)

// Comments start after whitespace, a bracket or a separator (or at a line start), so `https://...`
// and `accept="image/*"` stay code. A comment that names a package does not keep it declared.
function withoutComments(text) {
  return text
    .replace(/(^|[\s{}();,])\/\*[\s\S]*?\*\//g, '$1')
    .replace(/(^|[\s{}();,])\/\/.*$/gm, '$1')
}

// `import x from 'p'`, `export * from 'p'`, `import 'p'`, `import('p')` and `require('p')`.
function importedPackages(source) {
  const text = withoutComments(source)
  const specifiers = [
    ...text.matchAll(/\bfrom\s*['"]([^'"\n]+)['"]/g),
    ...text.matchAll(/\bimport\s*['"]([^'"\n]+)['"]/g),
    ...text.matchAll(/\b(?:import|require)\s*\(\s*['"]([^'"\n]+)['"]\s*\)/g),
  ].map((match) => match[1])
  return new Set(
    specifiers
      .filter((spec) => !/^[./]/.test(spec) && !spec.startsWith('node:') && !builtins.has(spec.split('/')[0]))
      .map((spec) => spec.split('/').slice(0, spec.startsWith('@') ? 2 : 1).join('/')),
  )
}

// Declared dependencies that are imported, plus the peers those imports need (MUI needs @emotion/*,
// @react-three/fiber needs three), as the lockfile records them.
function unusedDependencies(project) {
  const declared = Object.keys(readJson(`${project}/package.json`).dependencies ?? {})
  const lock = readJson(`${project}/package-lock.json`)
  const imported = new Set(sourceFiles(resolve(root, project)).flatMap((file) => [...importedPackages(readFileSync(file, 'utf8'))]))
  const used = new Set(declared.filter((name) => imported.has(name)))
  for (const name of [...used]) {
    for (const peer of Object.keys(lock.packages[`node_modules/${name}`]?.peerDependencies ?? {})) used.add(peer)
  }
  return declared.filter((name) => !used.has(name))
}

describe('importedPackages', () => {
  it('reads every import form and reduces it to the package name', () => {
    const text = [
      'import a from "alpha/sub"',
      "import { b } from '@scope/beta/deep'",
      "import 'gamma/register'",
      "export * from 'delta'",
      "const e = await import('epsilon')",
      "const f = require( 'zeta' )",
      "import g from './local.js'",
      "import h from 'node:fs'",
      "import i from 'path'",
    ].join('\n')
    expect([...importedPackages(text)].sort()).toEqual(['@scope/beta', 'alpha', 'delta', 'epsilon', 'gamma', 'zeta'])
  })

  // A comment that names a package must not keep an unused dependency declared.
  it('ignores imports inside comments, but not code next to comment-like strings', () => {
    const text = [
      "// import x from 'line-comment'",
      "const note = 1 // copied from 'trailing-comment'",
      "/* const y = require('block-comment') */",
      '/**',
      " * import z from 'doc-comment'",
      ' */',
      "<div>{/* import w from 'jsx-comment' */}</div>",
      '<input accept="image/*" />',
      "import real from 'after-glob'",
      "const url = 'https://cdn.example/a.js'; import kept from 'after-url'",
      "import last from 'end' // trailing note",
    ].join('\n')
    expect([...importedPackages(text)].sort()).toEqual(['after-glob', 'after-url', 'end'])
  })
})

describe.each(['app', 'backend'])('%s declares only dependencies it uses', (project) => {
  it('every runtime dependency is imported or is the peer of one', () => {
    const unused = unusedDependencies(project).filter((name) => !KNOWN_UNUSED[project].includes(name))
    expect(unused, `remove from ${project}/package.json, or import them`).toEqual([])
  })

  it('the lockfile was regenerated with the manifest', () => {
    const manifest = readJson(`${project}/package.json`).dependencies
    expect(readJson(`${project}/package-lock.json`).packages[''].dependencies).toEqual(manifest)
  })

  it('the known-unused list holds only packages that are still declared and unused', () => {
    expect(unusedDependencies(project).filter((name) => KNOWN_UNUSED[project].includes(name)).sort())
      .toEqual([...KNOWN_UNUSED[project]].sort())
  })
})
