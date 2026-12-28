import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { MAX_MESSAGE_BYTES, PROTOCOL, PROTOCOL_VERSION, TOAST_LEVELS, TOKEN_REQUEST_REASONS } from './constants'
import { modulePath } from './manifest'
import { ProtocolConfigError, assertExactOrigin } from './origin'
import { MAX_MODULE_PATH, isModulePath } from './paths'
import { isWithinSizeLimit } from './size'
import { parseSummary } from './summary'
import { isEnvelope, parseModuleToShell, parseShellToModule } from './validate'

// Property-based fuzzing of the checks that guard the shell's trust boundary (ADR 0001): every
// message a module posts, every path it asks the shell to open and every origin the shell trusts
// passes through them. Each property runs on hundreds of generated inputs, built to reach the edge
// cases the hand-written tests name (dot segments, encodings, backslashes, hostile objects).

const SHELL = 'https://one.shazlo.com'
const MODULE = 'https://vendors.shazlo.com'
const BASE = '/vendors'

// The pieces a path escape is made of, so the generator reaches them far more often than random text.
const pathPiece = fc.oneof(
  fc.constantFrom('/', '//', '.', '..', '%2e', '%2E', '%2e%2e', '.%2e', '%2e.', '\\', '%5c', '?', '#', '@', ':', '%2f', '%00'),
  fc.constantFrom(' ', '\t', '\n', '\r', '\u0000', '\u007f', ' ', ' ', '．', '。', 'ä', '😀'),
  fc.string({ minLength: 1, maxLength: 6 }),
)
const pathLike = fc
  .array(pathPiece, { maxLength: 16 })
  .map((pieces) => pieces.join(''))
  .chain((rest) => fc.constantFrom(rest, `/${rest}`, `/a/${rest}`))
// Paths built segment by segment, so dot segments (plain or encoded) often stand alone, where a
// browser resolves them, rather than inside other text.
const segment = fc.oneof(
  { weight: 3, arbitrary: fc.constantFrom('.', '..', '%2e', '%2E', '%2e%2e', '%2E%2e', '.%2e', '%2e.', '..;', '...', '', '%2f..', '\\..') },
  { weight: 2, arbitrary: fc.stringMatching(/^[a-z0-9_-]{1,8}$/) },
  { weight: 1, arbitrary: fc.array(pathPiece, { maxLength: 4 }).map((pieces) => pieces.join('')) },
)
const segmentPath = fc
  .tuple(fc.array(segment, { minLength: 1, maxLength: 8 }), fc.constantFrom('', '?q=1', '#top', '?next=/../..', '#/../..'))
  .map(([segments, tail]) => `/${segments.join('/')}${tail}`)
const anyPath = fc.oneof(
  { weight: 4, arbitrary: segmentPath },
  { weight: 2, arbitrary: pathLike },
  { weight: 1, arbitrary: fc.string({ unit: 'binary', maxLength: 64 }) },
  { weight: 1, arbitrary: fc.string({ unit: 'grapheme', maxLength: 64 }) },
)

describe('isModulePath (fuzzed)', () => {
  it('never lets an accepted path leave the module, whether the shell or the module resolves it', async () => {
    await fc.assert(
      fc.property(anyPath, (path) => {
        if (!isModulePath(path)) return
        // The shell appends it to the module's base path on its own origin...
        const inShell = new URL(BASE + path, SHELL)
        expect(inShell.origin).toBe(SHELL)
        expect(inShell.pathname === BASE || inShell.pathname.startsWith(`${BASE}/`)).toBe(true)
        // ...and the module resolves it against its own origin.
        expect(new URL(path, MODULE).origin).toBe(MODULE)
      }),
      { numRuns: 2000 },
    )
  })

  it('accepts only bounded strings that start with one slash, with no backslash, whitespace or control character', async () => {
    await fc.assert(
      fc.property(anyPath, (path) => {
        if (!isModulePath(path)) return
        expect(path.length).toBeGreaterThan(0)
        expect(path.length).toBeLessThanOrEqual(MAX_MODULE_PATH)
        expect(path.startsWith('/') && !path.startsWith('//')).toBe(true)
        // eslint-disable-next-line no-control-regex
        expect(path).not.toMatch(/[\\\s\u0000-\u001f\u007f]/)
      }),
      { numRuns: 2000 },
    )
  })

  it('agrees with the manifest and summary schema, and never throws on any value', async () => {
    await fc.assert(
      fc.property(fc.oneof(anyPath, fc.anything()), (value) => {
        expect(modulePath.safeParse(value).success).toBe(isModulePath(value))
      }),
    )
  })
})

describe('assertExactOrigin (fuzzed)', () => {
  const candidate = fc.oneof(
    fc.webUrl({ withQueryParameters: true, withFragments: true }),
    fc.webUrl().map((url) => new URL(url).origin),
    fc.constantFrom('http://localhost:5173', 'http://127.0.0.1:8080', 'http://[::1]:3000', 'https://*.shazlo.com', 'null', 'https://a.test/'),
    fc.string({ maxLength: 40 }),
    fc.anything(),
  )

  it('either refuses with a ProtocolConfigError or returns one exact https origin (http only for loopback in development)', async () => {
    await fc.assert(
      fc.property(candidate, fc.boolean(), (origin, development) => {
        let result: string
        try {
          result = assertExactOrigin(origin, { development, name: 'ORIGIN' })
        } catch (error) {
          expect(error).toBeInstanceOf(ProtocolConfigError)
          return
        }
        expect(result).toBe(origin)
        const url = new URL(result)
        expect(url.origin).toBe(result)
        if (url.protocol === 'http:') {
          expect(development).toBe(true)
          expect(['localhost', '127.0.0.1', '[::1]']).toContain(url.hostname)
        } else {
          expect(url.protocol).toBe('https:')
        }
      }),
      { numRuns: 1000 },
    )
  })
})

describe('isWithinSizeLimit (fuzzed)', () => {
  const encoder = new TextEncoder()

  it('measures plain JSON exactly, in UTF-8 bytes', async () => {
    // Any Unicode text, and limits that often fall between the JSON's length in characters and in
    // bytes: the one range where counting characters instead of bytes would let a message through.
    const valueAndLimit = fc.jsonValue({ stringUnit: 'grapheme' }).chain((value) => {
      const json = JSON.stringify(value)
      const bytes = encoder.encode(json).length
      return fc.tuple(fc.constant(value), fc.oneof(fc.integer({ min: 0, max: 4096 }), fc.integer({ min: Math.max(0, json.length - 2), max: bytes + 2 })))
    })
    await fc.assert(
      fc.property(valueAndLimit, ([value, limit]) => {
        const json = JSON.stringify(value)
        const expected = json === undefined || encoder.encode(json).length <= limit
        expect(isWithinSizeLimit(value, limit)).toBe(expected)
      }),
      { numRuns: 1000 },
    )
  })

  it('never throws, whatever it is given', async () => {
    await fc.assert(
      fc.property(fc.anything({ withMap: true, withSet: true, withBigInt: true, withTypedArray: true, withSparseArray: true }), (value) => {
        expect(typeof isWithinSizeLimit(value, MAX_MESSAGE_BYTES)).toBe('boolean')
      }),
    )
  })
})

// Envelopes that look right, so the payload checks behind them are reached, not only the envelope's.
const uuid = fc.uuid()
const plausibleText = fc.oneof(fc.string({ maxLength: 40 }), fc.constantFrom('', 'ok', '<b>x</b>', 'a\nb', 'a\u0007b', 'x'.repeat(300)))
const word = fc.stringMatching(/^[a-z0-9._-]{1,12}$/)
// Mostly valid, sometimes not, sometimes missing: so each payload check both passes and fails.
const field = <T,>(valid: fc.Arbitrary<T>) =>
  fc.oneof({ weight: 12, arbitrary: valid }, { weight: 1, arbitrary: plausibleText }, { weight: 1, arbitrary: fc.anything() }, { weight: 1, arbitrary: fc.constant(undefined) })
// Mostly valid in-module paths, often something hostile.
const somePath = fc.oneof({ weight: 2, arbitrary: fc.constantFrom('/', '/queue', '/a/b?status=failed#top') }, { weight: 1, arbitrary: anyPath })
// A field no message has. It must never reach the receiver, at any depth.
const INJECTED = '__injected'
const plausiblePayload = fc.oneof(
  {
    weight: 5,
    arbitrary: fc.record({
      // auth
      accessToken: field(word),
      expiresAt: field(fc.integer({ min: 1, max: 10_000_000_000 })),
      user: field(fc.record({ id: word, email: word.map((name) => `${name}@shazlo.test`), roles: fc.array(word, { maxLength: 3 }), [INJECTED]: fc.anything() })),
      locale: field(fc.constantFrom('en-IN', 'hi-IN')),
      // navigate, title
      path: field(somePath),
      title: field(plausibleText),
      // error (both ways)
      code: field(word),
      message: field(plausibleText),
      fatal: field(fc.boolean()),
      // ready
      module: field(word),
      moduleVersion: field(word),
      supportedVersions: field(fc.array(fc.integer({ min: 1, max: 3 }), { minLength: 1, maxLength: 3 })),
      // token:request, logout, toast
      reason: field(fc.constantFrom(...TOKEN_REQUEST_REASONS)),
      level: field(fc.constantFrom(...TOAST_LEVELS)),
      durationMs: field(fc.integer({ min: 0, max: 60_000 })),
      [INJECTED]: fc.anything(),
    }),
  },
  { weight: 1, arbitrary: fc.anything() },
)

const hasKey = (value: unknown, key: string): boolean =>
  typeof value === 'object' && value !== null && (Object.hasOwn(value, key) || Object.values(value).some((child) => hasKey(child, key)))
const mostly = <T,>(valid: fc.Arbitrary<T>, ...invalid: fc.Arbitrary<unknown>[]) =>
  fc.oneof({ weight: 8, arbitrary: valid as fc.Arbitrary<unknown> }, ...invalid.map((arbitrary) => ({ weight: 1, arbitrary })))
const envelope = fc.record(
  {
    protocol: mostly(fc.constant(PROTOCOL), plausibleText),
    v: mostly(fc.constant(PROTOCOL_VERSION), fc.integer({ min: -1, max: 3 }), fc.double()),
    type: mostly(fc.constantFrom('ready', 'title', 'token:request', 'logout', 'toast', 'error', 'auth', 'navigate'), fc.constantFrom('__proto__', 'constructor'), plausibleText),
    id: mostly(uuid, plausibleText),
    replyTo: mostly(uuid, plausibleText),
    sentAt: mostly(fc.nat(), fc.double()),
    payload: plausiblePayload,
    extra: fc.anything(),
  },
  { requiredKeys: ['protocol', 'v', 'type', 'id', 'sentAt', 'payload'] },
)
const message = fc.oneof(envelope, fc.anything())
const options = { acceptedVersions: [PROTOCOL_VERSION] }

describe('message parsing (fuzzed)', () => {
  it.each([
    ['parseModuleToShell', parseModuleToShell, ['error', 'logout', 'ready', 'title', 'toast', 'token:request']],
    ['parseShellToModule', parseShellToModule, ['auth', 'error', 'navigate']],
  ] as const)('%s never throws, and what it accepts is clean and reads back the same', async (_name, parse, expected) => {
    const accepted = new Set<string>()
    await fc.assert(
      fc.property(message, (data) => {
        const result = parse(data, options)
        if (result.ok) accepted.add(result.message.type)
        if (!result.ok) {
          expect(typeof result.reason).toBe('string')
          return
        }
        const { message: parsed } = result
        expect(parsed.protocol).toBe(PROTOCOL)
        expect(isEnvelope(parsed)).toBe(true)
        // Only the envelope's own fields survive; anything else the sender added is dropped.
        for (const key of Object.keys(parsed)) {
          expect(['protocol', 'v', 'type', 'id', 'replyTo', 'sentAt', 'payload']).toContain(key)
        }
        expect(hasKey(parsed, INJECTED)).toBe(false)
        // A message that passed is a fixed point: checking it again changes nothing.
        expect(parse(structuredClone(parsed), options)).toEqual(result)
      }),
      { numRuns: 2000 },
    )
    // The generator must reach the payload checks, not stop at the envelope: messages of every
    // type this side reads were accepted.
    expect([...accepted].sort()).toEqual(expected)
  })

  it('survives hostile objects: throwing getters and revoked proxies are just bad messages', async () => {
    await fc.assert(
      fc.property(envelope, fc.constantFrom('protocol', 'v', 'type', 'id', 'sentAt', 'payload'), (data, key) => {
        const hostile = { ...data }
        Object.defineProperty(hostile, key, {
          enumerable: true,
          get() {
            throw new Error('hostile getter')
          },
        })
        const { proxy, revoke } = Proxy.revocable(data, {})
        revoke()
        for (const candidate of [hostile, proxy]) {
          expect(parseModuleToShell(candidate, options).ok).toBe(false)
          expect(parseShellToModule(candidate, options).ok).toBe(false)
          expect(isEnvelope(candidate)).toBe(false)
        }
      }),
    )
  })
})

describe('parseSummary (fuzzed)', () => {
  it('never throws, and every link in a summary it accepts stays inside the module', async () => {
    const summaryLike = fc.record(
      {
        v: fc.oneof(fc.constant(1), fc.integer()),
        badge: fc.oneof(fc.constant(null), fc.record({ count: fc.integer({ min: -1, max: 99 }), label: plausibleText })),
        sections: fc.array(fc.anything(), { maxLength: 3 }),
        activity: fc.oneof(
          fc.constant(null),
          fc.record({
            title: plausibleText,
            empty: fc.record({ title: plausibleText }),
            items: fc.array(
              fc.record({
                title: plausibleText,
                status: fc.record({ tone: fc.constantFrom('positive', 'attention', 'other'), label: plausibleText }),
                at: fc.date({ noInvalidDate: true }).map((date) => date.toISOString()),
                actor_id: fc.oneof(uuid, plausibleText, fc.constant(null)),
                path: fc.oneof(anyPath, fc.constant(null)),
              }),
              { maxLength: 3 },
            ),
          }),
        ),
      },
      { requiredKeys: ['v', 'badge', 'sections'] },
    )
    await fc.assert(
      fc.property(fc.oneof(summaryLike, fc.anything()), (raw) => {
        const summary = parseSummary(raw)
        for (const item of summary?.activity?.items ?? []) {
          if (item.path != null) expect(isModulePath(item.path)).toBe(true)
        }
      }),
      { numRuns: 1000 },
    )
  })
})
