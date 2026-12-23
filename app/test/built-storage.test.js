/* global __dirname */
import { resolve } from 'node:path'
import { build } from 'vite'
import { expect, it } from 'vitest'

// Vitest loads packages the way Node does, so it cannot see what the site's bundler makes of them.
// Vite 8 handed redux-persist the storage module's wrapper instead of the storage, and every page
// rendered blank while the tests and the build both passed.
it('hands redux-persist a storage it can read once built', async () => {
  const [source] = Object.values(import.meta.glob('../src/main.jsx', { query: '?raw', import: 'default', eager: true }))
  const [, specifier] = source.match(/^import storage from ["']([^"']+)["']/m)
  const app = resolve(__dirname, '..')
  const main = resolve(app, 'src/main.jsx').replaceAll('\\', '/')

  // Build main.jsx itself, cut down to that one import, so the bundler treats it as it does the app.
  const result = await build({
    root: app,
    configFile: false,
    logLevel: 'silent',
    plugins: [{ name: 'storage-import-only', load: (id) => (id === main ? `import storage from '${specifier}'\nexport default storage` : null) }],
    build: {
      write: false,
      minify: false,
      rollupOptions: { input: main, preserveEntrySignatures: 'strict', output: { format: 'iife', name: 'bundle', exports: 'named' } },
    },
  })
  const [{ output }] = [result].flat()
  const bundle = new Function(`${output[0].code}\nreturn bundle`)()

  expect(typeof bundle.default.getItem).toBe('function')
}, 60_000)
