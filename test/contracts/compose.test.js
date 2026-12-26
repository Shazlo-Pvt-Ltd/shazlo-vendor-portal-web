import { readFileSync } from 'node:fs'
import { URL } from 'node:url'
import { describe, expect, it } from 'vitest'

// docker-compose.yml is the local development stack (and services-ci's compose job). Its services
// have development passwords, development signing secrets and unauthenticated stubs, so nothing in
// it may listen on the machine's network interfaces, and its images must be the ones reviewed.
// Read as text: the repository has no YAML parser of its own, and these lines have one shape.
const compose = readFileSync(new URL('../../docker-compose.yml', import.meta.url), 'utf8')
const envExample = readFileSync(new URL('../../.env.example', import.meta.url), 'utf8')

// Every `- "host:container"` entry under a `ports:` key.
function publishedPorts() {
  const lines = compose.split('\n')
  const ports = []
  lines.forEach((line, index) => {
    if (!/^\s+ports:\s*$/.test(line)) return
    const indent = line.search(/\S/)
    for (const entry of lines.slice(index + 1)) {
      if (entry.trim() === '' || entry.search(/\S/) <= indent) break
      if (entry.trim().startsWith('-')) ports.push(entry.trim().replace(/^-\s*/, '').replace(/^"|"$/g, ''))
    }
  })
  return ports
}

describe('docker-compose.yml', () => {
  it('publishes every port on 127.0.0.1 only', () => {
    const ports = publishedPorts()
    // Postgres, Redis, identity-api, vendor-api, vendor-admin-api, central-stub, Mailpit SMTP and UI.
    expect(ports).toHaveLength(8)
    expect(ports.filter((port) => !port.startsWith('127.0.0.1:'))).toEqual([])
  })

  it('publishes no port of the app that takes Core\'s events', () => {
    const service = compose.replace(/\r\n/g, '\n').split(/\n {2}(?=[a-z][\w-]*:\n)/).find((block) => block.startsWith('vendor-events-api:'))
    expect(service).toContain('vendor_api.events_main:app')
    expect(service).not.toMatch(/^\s+ports:/m)
  })

  it('pins every image by digest beside its tag', () => {
    const images = [...compose.matchAll(/^\s+image:\s*(\S+)\s*$/gm)].map(([, image]) => image)
    expect(images.length).toBeGreaterThan(0)
    expect(images.filter((image) => !/^[\w./-]+:[\w.-]+@sha256:[0-9a-f]{64}$/.test(image))).toEqual([])
  })

  it('refuses to start Postgres until a password is set', () => {
    expect(compose).toContain('${POSTGRES_PASSWORD:?')
  })
})

// The comment lines just above `NAME=` in .env.example (a comment may cover several assignments).
function commentAbove(name) {
  const lines = envExample.split(/\r?\n/)
  let index = lines.findIndex((line) => line.startsWith(`${name}=`))
  if (index === -1) return ''
  while (index > 0 && /^\w+=/.test(lines[index - 1])) index -= 1
  const comment = []
  while (index > 0 && lines[index - 1].startsWith('#')) comment.unshift(lines[(index -= 1)])
  return comment.join('\n')
}

describe('.env.example', () => {
  // Compose pastes these into postgresql:// URLs as they are, where @ : / # % and the like would
  // break the URL (or move the password into the host).
  it('gives every password that goes into a database URL the URL-safe character rule', () => {
    const urlPasswords = [...new Set([...compose.matchAll(/:\/\/\S*?\$\{(\w*PASSWORD)\b/g)].map(([, name]) => name))]
    expect(urlPasswords).toEqual(expect.arrayContaining(['POSTGRES_PASSWORD', 'VENDOR_SELLER_DB_PASSWORD']))
    for (const name of urlPasswords) {
      expect({ name, comment: commentAbove(name) }).toEqual({ name, comment: expect.stringMatching(/letters, digits, - and _/) })
    }
  })

  it('has no Postgres superuser password, so a copied .env does not start with a known one', () => {
    expect(envExample.split(/\r?\n/).filter((line) => line.startsWith('POSTGRES_PASSWORD='))).toEqual(['POSTGRES_PASSWORD='])
  })
})
