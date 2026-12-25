import { afterEach, describe, expect, it, vi } from 'vitest'

// Phones that stopped getting updates: Chrome before 120, Safari before 17.4 (an iPhone 8 or X). The
// app runs there, so the demo has to as well.
const kept = { withResolvers: Object.getOwnPropertyDescriptor(Promise, 'withResolvers'), canParse: Object.getOwnPropertyDescriptor(URL, 'canParse') }

describe('the demo on an older browser', () => {
  afterEach(() => {
    if (kept.withResolvers) Object.defineProperty(Promise, 'withResolvers', kept.withResolvers)
    if (kept.canParse) Object.defineProperty(URL, 'canParse', kept.canParse)
  })

  async function startOnAnOldPhone() {
    Reflect.deleteProperty(Promise, 'withResolvers')
    Reflect.deleteProperty(URL, 'canParse')
    vi.resetModules()
    return import('./olderBrowsers')
  }

  it('has a promise that can be settled from outside', async () => {
    const { NewerPromise } = await startOnAnOldPhone()
    const good = NewerPromise.withResolvers<number>()
    good.resolve(7)
    await expect(good.promise).resolves.toBe(7)
    const bad = NewerPromise.withResolvers<number>()
    bad.reject(new Error('no'))
    await expect(bad.promise).rejects.toThrow('no')
  })

  it('can tell whether an address is one', async () => {
    await startOnAnOldPhone()
    expect(URL.canParse('https://shazlo.store/a')).toBe(true)
    expect(URL.canParse('/a')).toBe(false)
    expect(URL.canParse('/a', 'https://shazlo.store')).toBe(true)
  })

  it('leaves a browser that has them alone', async () => {
    vi.resetModules()
    await import('./olderBrowsers')
    expect(Object.getOwnPropertyDescriptor(Promise, 'withResolvers')?.value).toBe(kept.withResolvers?.value)
    expect(Object.getOwnPropertyDescriptor(URL, 'canParse')?.value).toBe(kept.canParse?.value)
  })

  it('is ready before the mock API library loads', async () => {
    const { readFileSync } = await import('node:fs')
    const { join } = await import('node:path')
    const imports = readFileSync(join(import.meta.dirname, 'browser.ts'), 'utf8').match(/^import .*$/gm)
    expect(imports?.[0]).toBe("import './olderBrowsers'")
  })
})
