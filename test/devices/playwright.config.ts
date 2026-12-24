import { defineConfig, devices } from '@playwright/test'

// The layout checks' own tests (layout.spec.ts): no app, no server, every engine.
export default defineConfig({
  testDir: '.',
  testMatch: ['layout.spec.ts', 'press.spec.ts'],
  outputDir: '../../test-results/devices',
  forbidOnly: Boolean(process.env.CI),
  reporter: 'list',
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
    { name: 'webkit', use: { ...devices['Desktop Safari'] } },
    { name: 'firefox', use: { ...devices['Desktop Firefox'] } },
  ],
})
