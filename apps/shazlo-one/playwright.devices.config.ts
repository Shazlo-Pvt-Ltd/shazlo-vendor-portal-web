import { defineConfig } from '@playwright/test'
import { deviceProjects } from '../../test/devices/matrix'

// Every Shazlo One screen and Vendors page on phones, tablets and the desktop engines (e2e-devices/),
// on the demo data: the identity mock in the browser and the mock vendor-api (README.md, "Run it").
const server = (command: string, url: string) => ({ command, url, reuseExistingServer: !process.env.CI, timeout: 180_000, stdout: 'ignore' as const, stderr: 'pipe' as const })

export default defineConfig({
  testDir: './e2e-devices',
  outputDir: 'test-results/devices',
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  timeout: 60_000,
  expect: { timeout: 15_000 },
  reporter: process.env.CI ? [['list'], ['html', { open: 'never', outputFolder: 'playwright-report' }]] : 'list',
  use: { baseURL: 'http://localhost:5192', locale: 'en-IN', timezoneId: 'Asia/Kolkata', trace: 'retain-on-failure' },
  projects: deviceProjects(),
  webServer: [
    server('npm run serve -w @shazlo/mock-vendor-api --prefix ../..', 'http://localhost:5194/v1/admin/module-summary'),
    server('npm run dev -w @shazlo/vendor-admin --prefix ../..', 'http://localhost:5193'),
    server('npm run dev', 'http://localhost:5192'),
  ],
})
