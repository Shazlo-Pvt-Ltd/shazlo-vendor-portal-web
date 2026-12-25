import { describe, expect, it } from 'vitest'

// The seller sign-up posted passwords over http to an address on somebody's LAN (#384). Nothing the
// site is built from may name a clear-text (http, ws) address or one that only means something on
// the visitor's own machine or network.
const CLEAR_TEXT = /(?<![a-z])(?:http|ws):(?:\\?\/){2}(?!www\.w3\.org\/)/i // www.w3.org: XML namespace names, never fetched
const PRIVATE_HOST = /(?<![\d.])(?:(?:10|127)(?:\.\d{1,3}){3}|(?:192\.168|169\.254|172\.(?:1[6-9]|2\d|3[01]))(?:\.\d{1,3}){2}|0\.0\.0\.0)(?!\.?\d)|(?<![a-z])localhost(?![a-z])|\[(?:::1\]|f[cd][0-9a-f]{2}:|fe80:)|\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)*\.local(?![a-z0-9.-])/i

const insecure = (text) => CLEAR_TEXT.test(text) || PRIVATE_HOST.test(text)

describe('no clear-text or private-network address in app/src (#384)', () => {
  it.each([
    'fetch("http://192.168.31.12:8000/v1/seller-signup/")',
    'axios.get("http://localhost:5000/api/admin/sellers")',
    'new WebSocket("ws://example.test")',
    'const API = "https://192.168.0.10/v1"',
    'const API = "https://10.0.0.5"',
    'const API = "//172.16.4.1:8000"',
    "const HOST = '127.0.0.1'",
    'open localhost.',
    'fetch("https://[::1]:8000")',
    'HTTP://EXAMPLE.TEST',
    'fetch("https://[fd12::7]/v1")',
    'const API = "https://office-pc.local:8000"',
  ])('the check catches %s', (text) => {
    expect(insecure(text)).toBe(true)
  })

  it.each([
    'https://vendors.shazlo.store',
    'xmlns="http://www.w3.org/2000/svg"',
    'localStorage.getItem("shadow_user")',
    'version 110.0.0.1',
    'https://172.32.0.1',
    'window.location.hostname',
    'https://shazlo.locale.example',
  ])('the check allows %s', (text) => {
    expect(insecure(text)).toBe(false)
  })

  it('finds none', () => {
    const sources = import.meta.glob('../src/**/*.{js,jsx,ts,tsx,mjs,cjs,json,css,html,svg}', { query: '?raw', import: 'default', eager: true })
    const files = Object.keys(sources)
    // The scan must see the files that had them; an empty glob would pass for the wrong reason.
    expect(files).toEqual(expect.arrayContaining(['../src/CRMPanel.jsx', '../src/AdminPortal.jsx', '../src/components/CatalogUpload.jsx']))
    const offenders = files.flatMap((file) => sources[file].split('\n')
      .map((line, index) => (insecure(line) ? `${file}:${index + 1}` : null))
      .filter(Boolean))
    expect(offenders).toEqual([])
  })
})
