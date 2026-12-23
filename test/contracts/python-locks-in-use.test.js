import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { URL, fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// Issue #290: every Python project installs exact, hashed versions (its lock, made by
// .github/scripts/lock-python.sh), a Dependabot bump of a lock runs the full services-ci, and each
// project's README says how to update its lock. pinned-dependencies.test.js checks the locks' format
// and that no install resolves from an index; this file checks that the locks are actually used.
const root = fileURLToPath(new URL('../../', import.meta.url))
// Line endings normalised: Windows checkouts may have CRLF.
const read = (path) => readFileSync(resolve(root, path), 'utf8').replace(/\r\n/g, '\n')

const projects = [
  ...['identity-api', 'vendor-api', 'central-stub'].map((name) => ({ name, dir: `services/${name}`, service: true })),
  ...['py-auth', 'py-security'].map((name) => ({ name, dir: `packages/${name}`, service: false })),
]

describe('services-ci installs every Python project from its lock', () => {
  const workflow = read('.github/workflows/services-ci.yml')

  // The checks below walk the list above, so a project added without a lock must show up here.
  it('knows every Python project in the repository', () => {
    const tracked = execFileSync('git', ['ls-files', '-z', '--', '*pyproject.toml'], { cwd: root, encoding: 'utf8' })
    const dirs = tracked.split('\0').filter(Boolean).map((path) => path.replace(/\/?pyproject\.toml$/, ''))
    expect(dirs.sort()).toEqual(projects.map(({ dir }) => dir).sort())
  })

  it('tests all five projects', () => {
    const matrix = /^\s+service:\s*\[([^\]]*)\]/m.exec(workflow)?.[1]
    expect(matrix?.split(',').map((name) => name.trim())).toEqual(projects.map(({ name }) => name))
  })

  it('runs on every pull request and push to main, with no path filter, so a lock bump runs it all', () => {
    const on = /^on:\n((?:[ \t]+.*\n|\n)*)/m.exec(workflow)?.[1] ?? ''
    expect(on).toMatch(/^\s+pull_request:\s*$/m)
    expect(on).toMatch(/^\s+push:\s*$/m)
    expect(on).not.toMatch(/paths(-ignore)?\s*:/)
  })

  it('installs third-party packages only from the hash-locked requirements-dev.txt, as wheels', () => {
    expect(workflow).toMatch(/^\s+pip install --require-hashes --only-binary :all: -r requirements-dev\.txt\s*$/m)
    expect(workflow).toMatch(/cache-dependency-path: .*\/requirements-dev\.txt\s*$/m)
    // --no-deps installs trust the lock, so pip check must fail the job when it no longer fits.
    expect(workflow).toMatch(/^\s+pip check\s*$/m)
  })

  it.each(projects)('$dir has the locks CI and its image install', ({ dir, service }) => {
    expect(existsSync(resolve(root, dir, 'requirements-dev.txt'))).toBe(true)
    if (service) expect(existsSync(resolve(root, dir, 'requirements.txt'))).toBe(true)
  })
})

describe("Dependabot's pip updates", () => {
  it('cover exactly the directories that hold the locks', () => {
    const config = read('.github/dependabot.yml')
    const entry = /- package-ecosystem: pip\n((?:[ \t]+.*\n)*)/.exec(config)?.[1] ?? ''
    const directories = JSON.parse(/directories:\s*(\[[^\]]*\])/.exec(entry)?.[1] ?? '[]')
    expect(directories).toEqual(projects.map(({ dir }) => `/${dir}`))
  })
})

describe('each README says how to update the lock', () => {
  it.each(projects)('$dir/README.md', ({ dir }) => {
    const readme = read(`${dir}/README.md`)
    // With uv, which the script needs and the install steps above it do not bring.
    expect(readme, 'the command that regenerates the lock').toContain('pip install uv && bash .github/scripts/lock-python.sh')
    // Every README already named requirements-dev.txt in its install steps; the update paragraph
    // also says where the ranges stay.
    expect(readme, 'where the ranges stay').toMatch(/`pyproject\.toml` keeps the ranges/)
  })
})
