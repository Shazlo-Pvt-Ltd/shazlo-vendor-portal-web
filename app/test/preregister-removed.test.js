import { describe, expect, it } from 'vitest'
import * as services from '../src/services/api'

// The pre-registration client and button called /api/preregister/* routes that the backend never
// mounted (and that could not work); both were removed with the routes (#385).
describe('pre-registration client removed (#385)', () => {
  it('services/api.js no longer exports a pre-registration client', () => {
    expect(Object.keys(services).sort()).toEqual(['default', 'healthCheck'])
  })

  it('no file in app/src refers to pre-registration', () => {
    const sources = import.meta.glob('../src/**/*.{js,jsx,ts,tsx,mjs,cjs}', { query: '?raw', import: 'default', eager: true })
    const files = Object.keys(sources)
    // The scan must see the files that used it; an empty glob would pass for the wrong reason.
    expect(files).toEqual(expect.arrayContaining(['../src/services/api.js', '../src/Landing.jsx']))
    expect(files).not.toContain('../src/components/PreRegisterButton.jsx')
    expect(files.filter((file) => /pre-?regist/i.test(sources[file]))).toEqual([])
  })
})
