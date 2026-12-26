// Builds an app and serves the build, for the slow-connection test (playwright.slow.config.ts): the
// dev server sends hundreds of unbundled modules, which says nothing about what an admin downloads.
//
//   node e2e/support/serve-built.mjs <app folder>
//
// `vite build` refuses http://localhost on purpose (src/config/env.ts), so the app's own config is
// loaded as `npm run dev` loads it (same settings, port, headers and proxy) and built from that:
// minified, chunked and compressed like a release, still speaking to the stack on this machine.
/* global process */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { build, loadConfigFromFile, mergeConfig, preview } from 'vite'

const root = resolve(process.argv[2] ?? '.')
process.chdir(root)

const loaded = await loadConfigFromFile({ command: 'serve', mode: 'development' }, join(root, 'vite.config.ts'), root)
if (!loaded) throw new Error(`No vite.config.ts in ${root}`)
const { server = {} } = loaded.config

const config = mergeConfig(loaded.config, {
  configFile: false,
  root,
  logLevel: 'warn',
  // The protocol client accepts an http origin only in development (ADR 0001).
  define: { 'import.meta.env.DEV': 'true' },
  build: { outDir: mkdtempSync(join(tmpdir(), 'shazlo-e2e-')), emptyOutDir: true },
  preview: { port: server.port, strictPort: true, headers: server.headers, proxy: server.proxy },
})

await build(config)
const served = await preview(config)
served.printUrls()
