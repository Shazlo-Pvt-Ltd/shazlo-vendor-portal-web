import { readFileSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { URL, fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// CODEOWNERS leaves some paths (most docs) without an owner on purpose. The paths here guard a trust
// boundary, decide what CI installs or hold the checks' configuration, so each keeps an owner.
const root = fileURLToPath(new URL('../../', import.meta.url))
const owned = readFileSync(resolve(root, '.github/CODEOWNERS'), 'utf8')
  .split(/\r?\n/)
  .filter((line) => line.trim() && !line.startsWith('#'))
  .map((line) => line.trim().split(/\s+/))

const packages = readdirSync(resolve(root, 'packages'), { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => `/packages/${entry.name}/`)

describe('.github/CODEOWNERS', () => {
  it.each([
    ...packages,
    '/apps/', '/app/', '/backend/', '/services/', '/docker/', '/docker-compose.yml', '/deploy/',
    '/.github/', '/test/contracts/', '/docs/adr/',
    '/package.json', '/package-lock.json', '/.npmrc', '/tsconfig.base.json',
    '/.gitleaks.toml', '/.gitleaksignore', '/.gitignore',
  ])('names an owner for %s', (path) => {
    const [, ...owners] = owned.findLast(([pattern]) => pattern === path) ?? []
    expect(owners.length).toBeGreaterThan(0)
    for (const owner of owners) expect(owner).toMatch(/^@[\w-]+(\/[\w-]+)?$/)
  })
})
