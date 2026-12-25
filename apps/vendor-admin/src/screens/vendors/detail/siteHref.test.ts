import { describe, expect, it } from 'vitest'
import { siteHref } from './ApplicationTab'

// A brand's "Instagram or website" answer at sign-up (the portal's lib/validators.ts isValidLink): an
// Instagram handle, with or without its @, or a web address, with or without https://.
describe('siteHref', () => {
  it.each([
    ['@kalkistudio', 'https://www.instagram.com/kalkistudio'],
    ['@kalki.studio', 'https://www.instagram.com/kalki.studio'],
    ['  @kalki_studio ', 'https://www.instagram.com/kalki_studio'],
    ['kalkistudio', 'https://www.instagram.com/kalkistudio'],
    ['kalki_studio', 'https://www.instagram.com/kalki_studio'],
  ])('links the handle %j to its Instagram profile', (site, href) => {
    expect(siteHref(site)).toBe(href)
  })

  it.each([
    ['kalkistudio.in', 'https://kalkistudio.in'],
    ['instagram.com/kalkistudio', 'https://instagram.com/kalkistudio'],
    ['shop.kalkistudio.in/about?from=signup', 'https://shop.kalkistudio.in/about?from=signup'],
  ])('links the bare address %j over https', (site, href) => {
    expect(siteHref(site)).toBe(href)
  })

  it.each(['https://kalkistudio.in', 'https://www.instagram.com/kalkistudio/', 'https://kalkistudio.in/shop#new'])('keeps the https address %j as it is', (site) => {
    expect(siteHref(site)).toBe(site)
  })

  it.each([
    ['javascript:', 'javascript:alert(1)'],
    ['javascript: in capitals', 'JAVASCRIPT:alert(1)'],
    ['data:', 'data:text/html,<b>x</b>'],
    ['http:', 'http://kalkistudio.in'],
    ['ftp:', 'ftp://kalkistudio.in'],
    ['credentials', 'https://user:pw@kalkistudio.in'],
    ['an empty user name', 'https://@kalkistudio.in'],
    ['a host with no dot', 'https://kalkistudio'],
    ['a handle in a URL host', 'https://@kalkistudio'],
    ['a protocol-relative address', '//kalkistudio.in'],
    ['a backslash', 'https://kalkistudio.in\\@evil.test'],
    ['spaces', 'kalki studio'],
    ['a lone @', '@'],
    ['a handle with a space', '@kalki studio'],
    ['a handle that is too long', `@${'k'.repeat(31)}`],
    ['nothing', '   '],
  ])('is no link for %s (%j)', (_name, site) => {
    expect(siteHref(site)).toBeUndefined()
  })
})
