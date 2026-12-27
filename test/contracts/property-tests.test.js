import { readFileSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { URL, fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// fast-check's assert returns a promise (since version 5). A test that does not await it has already
// passed by the time a failing case is found, so every call has to be awaited.
const root = fileURLToPath(new URL('../../', import.meta.url))

const testFiles = ['apps', 'packages'].flatMap((top) =>
  readdirSync(resolve(root, top), { recursive: true })
    .map((path) => `${top}/${path.replaceAll('\\', '/')}`)
    .filter((path) => /\.test\.[jt]sx?$/.test(path) && !path.includes('node_modules/')),
)
const propertyTests = testFiles.filter((path) => /from 'fast-check'/.test(readFileSync(resolve(root, path), 'utf8')))

describe('property tests wait for fast-check', () => {
  it('finds them', () => {
    expect(propertyTests).toContain('packages/shell-protocol/src/fuzz.test.ts')
  })

  it.each(propertyTests)('%s awaits every assert', (path) => {
    const source = readFileSync(resolve(root, path), 'utf8')
    expect(source.match(/(?<!await |return )\bfc\.assert\(/g)).toBeNull()
    // Only the namespace form, so the check above sees every call: a named import would slip past it.
    expect(source).toMatch(/^import \* as fc from 'fast-check'/m)
  })
})
