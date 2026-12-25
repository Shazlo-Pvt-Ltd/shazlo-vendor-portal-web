import { defineConfig } from '@playwright/test'
import { deviceProjects } from '../../test/devices/matrix'
import { DEMO_API_URL } from './playwright.config'

// Every seller screen on phones, tablets and the three desktop engines (e2e-devices/), against the
// demo build. A port of its own, so it can run beside the other suites.
const PORT = 5274

export default defineConfig({
  testDir: './e2e-devices',
  outputDir: 'test-results/devices',
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [['list'], ['html', { open: 'never', outputFolder: 'playwright-report' }]] : 'list',
  use: {
    baseURL: `http://localhost:${PORT}`,
    locale: 'en-IN',
    timezoneId: 'Asia/Kolkata',
    trace: 'retain-on-failure',
  },
  projects: deviceProjects(),
  webServer: {
    command: `npx vite build --outDir dist/devices && npx vite preview --outDir dist/devices --port ${PORT} --strictPort`,
    url: `http://localhost:${PORT}`,
    env: { VITE_MOCK_API: 'on', VITE_VENDOR_API_URL: DEMO_API_URL },
    reuseExistingServer: !process.env.CI,
    timeout: 600_000,
  },
})
