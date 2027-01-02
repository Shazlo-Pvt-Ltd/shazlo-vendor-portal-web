import { readFileSync } from 'node:fs'
import { URL } from 'node:url'
import { describe, expect, it } from 'vitest'

// deploy/ is the production stack on one VM (#444, docs/go-live.md): Caddy with TLS in front of the
// three public APIs, the worker and the events app beside them, Postgres and Redis behind. These checks
// keep the properties that make it safe. deploy/scripts/smoke-test.sh runs the stack itself (CI:
// services-ci, production-stack). Read as text, like compose.test.js: no YAML parser here.
const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const compose = read('deploy/compose.prod.yml')
const caddyfile = read('deploy/Caddyfile')
const envExample = read('deploy/.env.example')

// The lines of one top-level block ("services:", "networks:", "x-name: &name"), without its header.
const topBlock = (header) => {
  const lines = compose.split('\n')
  const start = lines.findIndex((line) => line === header || line.startsWith(`${header} `))
  if (start === -1) return ''
  const end = lines.findIndex((line, index) => index > start && /^\S/.test(line) && !line.startsWith('#'))
  return lines.slice(start + 1, end === -1 ? lines.length : end).join('\n')
}
const services = Object.fromEntries(
  topBlock('services:')
    .split(/\n(?= {2}[a-z][\w-]*:$)/m)
    .map((block) => [/^ {2}([a-z][\w-]*):$/m.exec(block)?.[1], block])
    .filter(([name]) => name),
)
const anchors = Object.fromEntries([...compose.matchAll(/^(x-[\w-]+): &([\w-]+)/gm)].map(([, key, anchor]) => [anchor, topBlock(`${key}:`)]))

/** A service's text with every anchor it merges (and the anchors those merge) written out after it. */
function resolved(name) {
  const seen = new Set()
  const expand = (text) =>
    text +
    [...text.matchAll(/\*([\w-]+)/g)]
      .map(([, anchor]) => {
        if (seen.has(anchor)) return ''
        seen.add(anchor)
        return `\n${expand(anchors[anchor] ?? '')}`
      })
      .join('')
  return expand(services[name] ?? '')
}
const OUR_IMAGE = /image: shazlo\.local\/(identity|vendor)-api:/
const ourServices = Object.keys(services).filter((name) => OUR_IMAGE.test(resolved(name)))
const APPS = ['identity-api', 'vendor-api', 'vendor-admin-api', 'vendor-worker', 'vendor-events-api']

// Every ${NAME...} Compose reads from the environment ($$ is a literal dollar for the container's shell).
const variables = [...compose.replace(/\$\$/g, '').replace(/^\s*#.*$/gm, '').matchAll(/\$\{(\w+)(:\?|:-)?([^}]*)\}?/g)].map(([, name, operator, rest]) => ({ name, operator, rest }))
const SECRET = /PASSWORD|SECRET|KEYS?$|_KEY_|HMAC|TOKEN/
const exampleValues = Object.fromEntries(envExample.split('\n').flatMap((line) => (/^(\w+)=(.*)$/.exec(line) ? [[RegExp.$1, RegExp.$2]] : [])))

describe('deploy/compose.prod.yml', () => {
  it('has the processes go-live needs', () => {
    expect(Object.keys(services)).toEqual(expect.arrayContaining(['caddy', 'postgres', 'redis', ...APPS]))
    expect(ourServices).toEqual(expect.arrayContaining(APPS))
  })

  it('publishes ports on Caddy only: HTTP and HTTPS', () => {
    for (const name of Object.keys(services)) {
      if (name !== 'caddy') expect(resolved(name), name).not.toMatch(/^\s+ports:/m)
    }
    const ports = [...services.caddy.split(/^ {4}ports:\n/m)[1].matchAll(/^ {6}- "([^"]+)"$/gm)].map(([, port]) => port)
    expect(ports).toEqual(['0.0.0.0:80:80', '0.0.0.0:443:443', '0.0.0.0:443:443/udp'])
  })

  // The stack's networks have no IPv6, so Docker would relay an IPv6 client through its own proxy:
  // Caddy would see the bridge's gateway for every one of them, and they would share one rate limit.
  it('takes IPv4 clients only, and go-live asks for no IPv6 record', () => {
    const goLive = read('docs/go-live.md')
    expect(goLive).toContain('Add no AAAA record')
    expect(goLive).not.toMatch(/and AAAA, if/)
  })

  it('gives no container the host network, privileges or the Docker socket', () => {
    expect(compose).not.toMatch(/network_mode:|privileged:|docker\.sock|pid: host/)
  })

  it('runs every app with ENV=prod and nothing from development', () => {
    for (const name of APPS) expect(resolved(name), name).toMatch(/^ {2,}ENV: prod$/m)
    expect(compose).not.toMatch(/ENV: (dev|test)\b|mailpit|central-stub|localhost:5\d{3}|SMTP_SECURITY: none/)
  })

  it('runs every container of ours without capabilities, new rights or a writable filesystem', () => {
    for (const name of [...ourServices, 'redis', 'caddy']) {
      const text = resolved(name)
      expect(text, name).toMatch(/^ {2,}cap_drop: \[ALL\]$/m)
      expect(text, name).toMatch(/^ {2,}security_opt: \["no-new-privileges:true"\]$/m)
      expect(text, name).toMatch(/^ {2,}read_only: true$/m)
    }
    for (const name of Object.keys(services)) expect(resolved(name), name).toMatch(/no-new-privileges:true/)
    // The one capability given back, to the one process that needs it.
    expect(services.caddy).toMatch(/cap_add: \[NET_BIND_SERVICE\]/)
  })

  it('keeps uvicorn from trusting X-Forwarded-For on its own', () => {
    const commands = compose.split('\n').filter((line) => line.includes('"uvicorn"'))
    expect(commands.length).toBeGreaterThan(0)
    for (const command of commands) expect(command).toContain('"--no-proxy-headers"')
  })

  it('trusts Caddy’s one address as the proxy, and nothing wider', () => {
    const address = /ipv4_address: (\$\{\w+:-[\d.]+\})/.exec(services.caddy)?.[1]
    expect(address).toBeDefined()
    for (const name of ['identity-api', 'vendor-api']) {
      expect(resolved(name), name).toContain(`TRUSTED_PROXIES: ${address}/32`)
    }
    // Docker hands out the other addresses from a range that cannot take Caddy's.
    expect(topBlock('networks:')).toMatch(/ip_range:/)
  })

  it('keeps Postgres and Redis on a network with no way out or in', () => {
    expect(topBlock('networks:')).toMatch(/^ {2}data:\n {4}internal: true$/m)
    for (const name of ['postgres', 'redis']) expect(services[name], name).toMatch(/^ {4}networks: \[data\]$/m)
  })

  it('keeps the events app and the worker off the network Caddy is on', () => {
    for (const name of ['vendor-events-api', 'vendor-worker']) expect(services[name], name).not.toMatch(/edge/)
    expect(services['vendor-events-api']).toMatch(/profiles: \[events\]/)
  })

  it('requires a Redis password', () => {
    expect(services.redis).toContain('requirepass')
    expect(services.redis).toContain('${REDIS_PASSWORD:?')
    expect(services.redis).toContain('REDISCLI_AUTH')
  })

  it('has no default for any secret, and no variable that is silently empty', () => {
    expect(variables.length).toBeGreaterThan(20)
    expect(variables.filter((v) => !v.operator).map((v) => v.name)).toEqual([])
    for (const { name, operator, rest } of variables) {
      if (SECRET.test(name) && operator === ':-') expect({ name, default: rest }).toEqual({ name, default: '' })
    }
    expect(compose).not.toMatch(/(PASSWORD|SECRET): [^$\s]/)
  })

  it('names every required setting in deploy/.env.example, with no secret filled in', () => {
    const required = [...new Set(variables.filter((v) => v.operator === ':?').map((v) => v.name))]
    expect(required).toEqual(expect.arrayContaining(['POSTGRES_PASSWORD', 'REDIS_PASSWORD', 'PAYOUT_ENCRYPTION_KEYS', 'SMTP_HOST']))
    for (const name of required) expect(Object.keys(exampleValues), name).toContain(name)
    for (const [name, value] of Object.entries(exampleValues)) {
      if (SECRET.test(name) && !/_DIR$|_KID$/.test(name)) expect({ name, value }).toEqual({ name, value: '' })
    }
  })

  it('pins other people’s images by digest, and never pulls ours from a registry', () => {
    const images = Object.fromEntries(Object.keys(services).map((name) => [name, /image: (\S+)/.exec(resolved(name))?.[1] ?? '']))
    for (const [name, image] of Object.entries(images)) {
      if (image.startsWith('shazlo.local/')) expect(resolved(name), name).toMatch(/pull_policy: never|^ {4}build:$/m)
      else expect({ name, image }).toEqual({ name, image: expect.stringMatching(/^[\w./-]+:[\w.-]+@sha256:[0-9a-f]{64}$/) })
    }
    // The same Postgres and Redis as the local stack and CI: Dependabot moves them together.
    const local = [...read('docker-compose.yml').matchAll(/image: (\S+)/g)].map(([, image]) => image)
    expect(local).toContain(images.postgres)
    expect(local).toContain(images.redis)
  })
})

describe('deploy/Caddyfile', () => {
  const sites = [...caddyfile.matchAll(/^\{\$(\w+)\} \{\n([\s\S]*?)^\}$/gm)].map(([, host, body]) => ({ host, body }))

  it('serves the three public APIs and nothing else', () => {
    expect(sites.map((s) => [s.host, /reverse_proxy (\S+)/.exec(s.body)?.[1]])).toEqual([
      ['IDENTITY_HOST', 'identity-api:8001'],
      ['VENDOR_API_HOST', 'vendor-api:8002'],
      ['ADMIN_API_HOST', 'vendor-admin-api:8004'],
    ])
    expect(caddyfile).not.toMatch(/8005|events-api|file_server|tls internal|auto_https off/)
  })

  it('answers 404 for /internal on every site', () => {
    expect(caddyfile).toMatch(/^\(api\) \{\n(.*\n)*?\t@internal path \/internal \/internal\/\*\n\trespond @internal 404$/m)
    for (const { host, body } of sites) expect(body, host).toMatch(/^\timport api$/m)
  })

  it('never believes a client’s X-Forwarded-For', () => {
    expect(caddyfile).not.toMatch(/trusted_proxies|header_up X-Forwarded/)
  })

  it('limits request bodies as go-live says', () => {
    expect(sites.map((s) => /max_size (\S+)/.exec(s.body)?.[1])).toEqual(['1MB', '3MB', '1MB'])
  })
})

// #350: one set of host names, in the front ends' committed headers, the module registry and the stack.
describe('the production host names', () => {
  const csp = (app) => {
    const value = JSON.parse(read(`apps/${app}/vercel.json`)).headers[0].headers.find((h) => h.key === 'Content-Security-Policy').value
    return Object.fromEntries(value.split('; ').map((d) => { const [name, ...values] = d.split(' '); return [name, values] }))
  }
  const https = (name) => `https://${exampleValues[name]}`

  it('agree between the APIs, the front ends and the module registry', () => {
    const registry = JSON.parse(read('apps/shazlo-one/registry/production.json'))
    expect(csp('shazlo-one')['connect-src']).toEqual([https('IDENTITY_HOST'), https('VENDORS_HOST'), https('ADMIN_API_HOST')])
    expect(csp('shazlo-one')['frame-src']).toEqual([https('VENDORS_HOST')])
    expect(csp('vendor-admin')['frame-ancestors']).toEqual([https('ONE_HOST')])
    expect(csp('vendor-admin')['connect-src']).toEqual([https('ADMIN_API_HOST')])
    expect(csp('vendor-portal')['connect-src'][0]).toBe(https('VENDOR_API_HOST'))
    expect(registry[0].url).toBe(`${https('VENDORS_HOST')}/`)
    expect(new URL(registry[0].summaryUrl).origin).toBe(https('ADMIN_API_HOST'))
    expect(exampleValues.SELLER_HOST).toBe('seller.shazlo.store')
  })
})
