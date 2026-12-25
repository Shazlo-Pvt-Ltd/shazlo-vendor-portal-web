import { describe, expect, it } from 'vitest'

// The privacy page's address showed one domain and mailed another, so deletion requests left the
// company. Every address the site shows or mails is the one mailbox that is read.
const MAILBOX = 'connect@shazlo.store'
const ADDRESS = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g
const LINK = /href=["']mailto:([^"'?]+)[^>]*>([^<]*)</g

const addresses = (text) => text.match(ADDRESS) ?? []
// Literal mail links whose own text is an address that is not the one they open.
const mismatched = (text) => [...text.matchAll(LINK)].filter(([, target, label]) => addresses(label).some((shown) => shown !== target))

// Sample values, which are nobody's mailbox.
const EXAMPLES = /@example\.com$/i

describe('email addresses on the site', () => {
  it('catches a link that mails another address than it shows', () => {
    expect(mismatched('<a href="mailto:help@other.example">help@shazlo.store</a>')).toHaveLength(1)
    expect(mismatched('<a href="mailto:help@shazlo.store">help@shazlo.store</a><a href="mailto:x@y.example">Mail us</a>')).toHaveLength(0)
  })

  it('are all the one mailbox, and every link mails the address it shows', () => {
    const sources = import.meta.glob('../src/**/*.{js,jsx,html}', { query: '?raw', import: 'default', eager: true })
    const all = Object.entries(sources)
    for (const page of ['Privacy', 'Terms', 'Contact', 'FAQ']) expect(addresses(sources[`../src/${page}.jsx`])).toEqual(expect.arrayContaining([MAILBOX]))
    expect(all.flatMap(([file, text]) => addresses(text).filter((address) => address !== MAILBOX && !EXAMPLES.test(address)).map((address) => `${file}: ${address}`))).toEqual([])
    expect(all.flatMap(([file, text]) => mismatched(text).map(([link]) => `${file}: ${link}`))).toEqual([])
  })
})
