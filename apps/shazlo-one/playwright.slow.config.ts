import { defineConfig } from '@playwright/test'
import base from './playwright.config'
import { E2E } from './e2e/support/env'

/**
 * The slow-3G session (e2e/slow3g.spec.ts), run after the rest by `npm run e2e`. Same stack and same
 * ports, but the shell and the module are built and served (e2e/support/serve-built.mjs): the dev
 * server's unbundled modules would take minutes on 3G and say nothing about a release. Stop any dev
 * servers on 5192 and 5193 first.
 */
const [shell, module] = base.webServer as Exclude<typeof base.webServer, undefined | { command: string }>

export default defineConfig({
  ...base,
  testMatch: 'slow3g.spec.ts',
  testIgnore: [],
  // Its own folders: the first run's traces and report stay.
  timeout: 360_000,
  expect: { timeout: 60_000 },
  outputDir: 'test-results/slow-3g',
  reporter: process.env.CI ? [['list'], ['html', { open: 'never', outputFolder: 'playwright-report/slow-3g' }]] : 'list',
  projects: base.projects!.filter((p) => p.name === 'chromium'),
  webServer: [
    { ...shell!, command: 'node e2e/support/serve-built.mjs .', url: E2E.shellUrl, reuseExistingServer: false, timeout: 300_000 },
    { ...module!, command: 'node ../shazlo-one/e2e/support/serve-built.mjs .', url: E2E.moduleUrl, reuseExistingServer: false, timeout: 300_000 },
  ],
})
