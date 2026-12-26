import { execFileSync } from 'node:child_process'
import { URL, fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// app/public/app-release.apk (66 MB) was committed and served from the landing page (#387). The
// mobile app ships through the App Store and Play Store only, so no Android package is tracked and
// a new one is ignored. (The old file is still in history; rewriting it is a separate decision.)
const root = fileURLToPath(new URL('../../', import.meta.url))

const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' })

function isIgnored(path) {
  try {
    execFileSync('git', ['check-ignore', '--quiet', '--no-index', path], { cwd: root, stdio: 'ignore' })
    return true
  } catch (error) {
    if (error.status === 1) return false
    throw error
  }
}

describe('Android packages stay out of git', () => {
  it('tracks no .apk or .aab file', () => {
    const tracked = git('ls-files', '-z', '--', ':(glob,icase)**/*.apk', ':(glob,icase)**/*.aab')
      .split('\0')
      .filter(Boolean)
    expect(tracked).toEqual([])
  })

  it.each(['app/public/app-release.apk', 'app-release.aab', 'mobile/android/outputs/app-debug.apk'])(
    'ignores %s', (path) => {
      expect(isIgnored(path)).toBe(true)
    })
})

// Generated PDF copies of the docs kept text that had been corrected or removed in the Markdown.
describe('PDF copies of the docs stay out of git', () => {
  it('tracks none and ignores new ones', () => {
    expect(git('ls-files', '--', 'docs/pdf')).toBe('')
    expect(isIgnored('docs/pdf/architecture.pdf')).toBe(true)
  })
})
