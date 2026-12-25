// @vitest-environment node
import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it } from 'vitest'

// Issue #326: the module's scaffold builds, type-checks and runs in dev (5193) and preview (4193) from
// the repo's own scripts, and CI builds it the way production does. The ports are the ones Shazlo One's
// registries, identity-api's and vendor-admin-api's CORS lists and the e2e suite already name.
// Windows checkouts have CRLF line endings (core.autocrlf).
const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8').replaceAll('\r\n', '\n')
const pkg = JSON.parse(read('../../package.json')) as { name: string; scripts: Record<string, string> }
const rootPkg = JSON.parse(read('../../../../package.json')) as { workspaces: string[]; scripts: Record<string, string> }
const rootVitest = read('../../../../vitest.config.ts')
const appsCi = read('../../../../.github/workflows/apps-ci.yml')

describe('the scaffold’s scripts', () => {
  it('serves with Vite, type-checks with tsc and builds only after a clean type-check', () => {
    expect(pkg.name).toBe('@shazlo/vendor-admin')
    expect(pkg.scripts.dev).toBe('vite')
    expect(pkg.scripts.preview).toBe('vite preview --strictPort')
    expect(pkg.scripts.typecheck).toBe('tsc -p tsconfig.json')
    expect(pkg.scripts.build).toBe('tsc -p tsconfig.json && vite build')
    // vercel.json's headers are written from the one policy before every build (a no-op off Vercel).
    expect(pkg.scripts.prebuild).toBe('node scripts/write-vercel-headers.mjs')
  })

  it('is a workspace the root type-check and test runs reach', () => {
    expect(rootPkg.workspaces).toContain('apps/*')
    expect(rootPkg.scripts.typecheck).toBe('npm run typecheck --workspaces --if-present')
    expect(rootVitest).toContain("'apps/vendor-admin/vitest.config.ts'")
  })

  it('is built in CI as production builds it: with an exact https shell origin and vendor-api', () => {
    const step = appsCi.match(/- run: npm run build --workspace @shazlo\/vendor-admin\n\s+env:\n((?:\s+VITE_[A-Z_]+: .+\n)+)/)
    expect(step, 'apps-ci builds the Vendors module').not.toBeNull()
    expect(step![1]).toMatch(/VITE_SHELL_ORIGIN: https:\/\/[a-z0-9.-]+\n/)
    expect(step![1]).toMatch(/VITE_VENDOR_API_URL: https:\/\/[a-z0-9.-]+\n/)
    expect(appsCi).toContain('- run: npm run typecheck\n')
    expect(appsCi).toContain('- run: npm run test:ci\n')
  })
})

describe('the dev and preview servers', () => {
  const saved = { ...process.env }
  afterEach(() => {
    process.env = { ...saved }
  })
  type Server = { port: number; strictPort: boolean }
  const load = async (env: { mode: string; command: 'serve' | 'build'; isPreview: boolean }) => {
    const { default: config } = await import('../../vite.config')
    return (config as (e: typeof env) => { server: Server; preview: Server })(env)
  }

  it('run dev on 5193, and never on another port when it is taken', async () => {
    const { server } = await load({ mode: 'development', command: 'serve', isPreview: false })
    expect(server).toMatchObject({ port: 5193, strictPort: true })
  })

  it('run preview on 4193, and never on another port when it is taken', async () => {
    // Preview serves the production build, so it needs the production settings.
    process.env.VITE_SHELL_ORIGIN = 'https://one.shazlo.store'
    process.env.VITE_VENDOR_API_URL = 'https://vendor-admin-api.shazlo.store'
    const { preview } = await load({ mode: 'production', command: 'serve', isPreview: true })
    expect(preview).toMatchObject({ port: 4193, strictPort: true })
  })
})
