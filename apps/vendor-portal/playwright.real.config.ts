import { defineConfig, devices } from '@playwright/test'
import { E2E } from './e2e-real/support/env'

// The portal against a real vendor-api, vendor-admin-api, identity-api, Postgres, Redis and Mailpit
// (e2e-real/, README "Tests against the real services"). The browser-mock tests are
// playwright.config.ts.
//
// The portal is built and served as in production, except for NODE_ENV=development: a production
// build refuses an http:// API (src/config/env.ts), and that rule stays. `vite preview` sends the
// production security headers either way.
export default defineConfig({
  testDir: './e2e-real',
  outputDir: 'test-results',
  // One stack, one database, and sign-ins are rate limited.
  workers: 1,
  forbidOnly: Boolean(process.env.CI),
  retries: 0,
  timeout: 90_000,
  expect: { timeout: 15_000 },
  reporter: process.env.CI ? [['list'], ['html', { open: 'never', outputFolder: 'playwright-report' }]] : 'list',
  use: {
    baseURL: E2E.portalUrl,
    locale: 'en-IN',
    timezoneId: 'Asia/Kolkata',
    actionTimeout: 20_000,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [
    { name: 'desktop', use: { ...devices['Desktop Chrome'], viewport: { width: 1440, height: 900 } } },
    { name: 'mobile', grep: /@phone/, use: { ...devices['Pixel 7'], viewport: { width: 390, height: 844 } } },
  ],
  webServer: {
    command: 'npx vite build --outDir dist/real && npx vite preview --outDir dist/real',
    url: E2E.portalUrl,
    env: { NODE_ENV: 'development', VITE_MOCK_API: 'off', VITE_VENDOR_API_URL: E2E.vendorApiUrl },
    reuseExistingServer: false,
    timeout: 600_000,
  },
})
