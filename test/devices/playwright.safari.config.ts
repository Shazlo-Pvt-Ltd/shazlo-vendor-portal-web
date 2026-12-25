import { defineConfig } from '@playwright/test'

// Real Safari through safaridriver (safari.spec.ts). macOS only; docs/device-testing.md has the steps.
const root = new URL('../..', import.meta.url).pathname
const server = (command: string, url: string, env: Record<string, string> = {}) => ({ command, url, env, cwd: root, reuseExistingServer: !process.env.CI, timeout: 240_000, stdout: 'ignore' as const, stderr: 'pipe' as const })

export default defineConfig({
  testDir: '.',
  testMatch: 'safari.spec.ts',
  outputDir: '../../test-results/safari',
  // One Safari, one session.
  workers: 1,
  timeout: 90_000,
  retries: process.env.CI ? 1 : 0,
  forbidOnly: Boolean(process.env.CI),
  reporter: 'list',
  projects: [{ name: process.env.SAFARI_NAME ?? 'safari' }],
  webServer: [
    server('cd apps/vendor-portal && npx vite build --outDir dist/devices && npx vite preview --outDir dist/devices --port 5274 --strictPort', 'http://localhost:5274', { VITE_MOCK_API: 'on', VITE_VENDOR_API_URL: 'https://demo-api.shazlo.invalid' }),
    server('npm run serve -w @shazlo/mock-vendor-api', 'http://localhost:5194/v1/admin/module-summary'),
    server('npm run dev -w @shazlo/vendor-admin', 'http://localhost:5193'),
    server('npm run dev -w @shazlo/shazlo-one', 'http://localhost:5192'),
  ],
})
