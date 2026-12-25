import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import DownloadAppButton from '../src/components/Button'
import Hero from '../src/v2_components/Hero'
import { APP_STORE_URL, PLAY_STORE_URL } from '../src/storeLinks'

// The landing page used to serve a 66 MB APK from app/public (#387): anyone who could commit could
// swap the binary, it had no published checksum and it skipped Play review. The app is installed
// from the stores only.
const PLAY = 'https://play.google.com/store/apps/details?id=com.shazlo.mobile'
const APP_STORE = 'https://apps.apple.com/in/app/shazlo/id6756888889'

// Every file the build copies from app/public, and the text the site is built from. `exhaustive`
// makes the globs enter dot directories: the build copies and serves app/public/.well-known.
const publicFiles = Object.keys(import.meta.glob('../public/**/*', { query: '?url', exhaustive: true }))
const sources = import.meta.glob(
  [
    '../src/**/*.{js,jsx,ts,tsx,json,css,html,svg}',
    '../public/**/*.{html,json,js,txt,svg,webmanifest}',
    '../index.html',
    '../vercel.json',
  ],
  { query: '?raw', import: 'default', eager: true, exhaustive: true },
)

describe('store links', () => {
  it('names the store listings once, for every component to share', () => {
    expect(PLAY_STORE_URL).toBe(PLAY)
    expect(APP_STORE_URL).toBe(APP_STORE)
  })

  it('sends the landing page download button to the Play Store listing, not a file', () => {
    render(<DownloadAppButton />)
    const link = screen.getByRole('link', { name: /download app/i })
    expect(link.getAttribute('href')).toBe(PLAY)
    expect(link.hasAttribute('download')).toBe(false)
    expect(link.getAttribute('target')).toBe('_blank')
    expect(link.getAttribute('rel')).toMatch(/\bnoopener\b/)
    expect(link.getAttribute('rel')).toMatch(/\bnoreferrer\b/)
  })

  // A link inside a <button> is invalid HTML: the first Tab stop was the button, where Enter did
  // nothing, and a click or tap on the button's padding missed the link.
  it('makes the whole download button the link, with no button around it', () => {
    render(<DownloadAppButton />)
    const link = screen.getByRole('link', { name: /download app/i })
    expect(screen.queryByRole('button')).toBeNull()
    expect(link.classList.contains('button')).toBe(true)
  })

  it('keeps the hero links on the App Store and Play Store listings', () => {
    render(<Hero />)
    expect(screen.getByRole('link', { name: /app store/i }).getAttribute('href')).toBe(APP_STORE)
    expect(screen.getByRole('link', { name: /google play/i }).getAttribute('href')).toBe(PLAY)
  })
})

describe('no sideloaded app', () => {
  it('serves no .apk or .aab from app/public', () => {
    // Vite copies dot directories too (.well-known is served), so the scan must reach them.
    expect(publicFiles).toContain('../public/.well-known/assetlinks.json')
    expect(publicFiles.filter((path) => /\.(apk|aab)$/i.test(path))).toEqual([])
  })

  it('links to no .apk anywhere in the app source, public files or hosting config', () => {
    expect(Object.keys(sources)).toEqual(
      expect.arrayContaining([
        '../index.html',
        '../vercel.json',
        '../src/components/Button.jsx',
        '../public/.well-known/assetlinks.json',
      ]),
    )
    const offenders = Object.entries(sources)
      .filter(([, text]) => /\.apk\b/i.test(text))
      .map(([path]) => path)
    expect(offenders).toEqual([])
  })
})
