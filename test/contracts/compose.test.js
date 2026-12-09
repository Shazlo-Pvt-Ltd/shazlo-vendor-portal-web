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

  it('pins every image by digest beside its tag', () => {
    const images = [...compose.matchAll(/^\s+image:\s*(\S+)\s*$/gm)].map(([, image]) => image)
    expect(images.length).toBeGreaterThan(0)
    expect(images.filter((image) => !/^[\w./-]+:[\w.-]+@sha256:[0-9a-f]{64}$/.test(image))).toEqual([])
  })

  it('refuses to start Postgres until a password is set', () => {
    expect(compose).toContain('${POSTGRES_PASSWORD:?')
  })
})

describe('.env.example', () => {
  it('has no Postgres superuser password, so a copied .env does not start with a known one', () => {
    expect(envExample.split(/\r?\n/).filter((line) => line.startsWith('POSTGRES_PASSWORD='))).toEqual(['POSTGRES_PASSWORD='])
  })
})
