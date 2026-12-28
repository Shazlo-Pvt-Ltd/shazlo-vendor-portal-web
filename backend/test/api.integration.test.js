import { once } from 'node:events'
import http from 'node:http'
import net from 'node:net'
import { spawn } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { gzipSync } from 'node:zlib'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Writable } from 'node:stream'
import { readFileSync } from 'node:fs'
import dotenv from 'dotenv'
import mongoose from 'mongoose'
import { MongoMemoryServer } from 'mongodb-memory-server-core'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { v2 as cloudinary } from 'cloudinary'
import { corsOrigins, corsOriginsEmpty, createApp, legacyAdminEnabled } from '../app.js'
import Brand from '../models/Brand.js'
import Product from '../models/Product.js'
import WaitlistUser from '../models/WaitlistUser.js'

let mongo
let server
let baseUrl
let legacyServer
let legacyUrl

// Every route class with the same budget. The shared server below makes far more requests from
// 127.0.0.1 than any production budget allows; the rate limiting suite builds its own
// applications with tiny budgets.
const budgets = (limit) => ({ publicSubmit: { limit }, upload: { limit }, admin: { limit } })
// The admin and upload routes have no authentication and are mounted only with
// LEGACY_ADMIN_ENABLED=true (#264): `app` is the default composition, `legacyApp` mounts them.
// They also need a CORS allow-list, or createApp refuses to build the application.
const LEGACY = { LEGACY_ADMIN_ENABLED: 'true', CORS_ORIGIN: 'http://localhost:5173' }
const app = createApp({ rateLimits: budgets(100_000) })
const legacyApp = createApp({ env: LEGACY, rateLimits: budgets(100_000) })

async function listen(application) {
  const instance = application.listen(0, '127.0.0.1')
  await once(instance, 'listening')
  return {
    url: `http://127.0.0.1:${instance.address().port}`,
    close: () => new Promise((resolve, reject) => instance.close((error) => error ? reject(error) : resolve())),
  }
}

// Runs `test` against a fresh application (fresh rate-limit counters) and always closes it.
async function withServer(application, test) {
  const running = await listen(application)
  try {
    await test(running.url)
  } finally {
    await running.close()
  }
}

const brandInput = () => ({
  brand_name: 'Kalki Studio', founder_contact: 'Kiran', product_type: 'clothing',
  phone: '+919876543210', email: 'kiran@example.test', price_range: { min: 500, max: 5000 },
})
const waitlistInput = () => ({ name: 'Asha', email: 'asha@example.test', gender: 'Female', city: 'Delhi' })
const productInput = (overrides = {}) => ({
  productId: 'KS-001', name: 'Cotton shirt', category: 'Shirts', price: 1200, stock: 5, ...overrides,
})

async function request(path, { method = 'GET', body, raw, headers = {}, base = baseUrl } = {}) {
  const response = await fetch(`${base}${path}`, {
    method, headers: { 'Content-Type': 'application/json', ...headers },
    body: raw ?? (body === undefined ? undefined : JSON.stringify(body)),
  })
  return { status: response.status, headers: response.headers, text: await response.text() }
}
const json = (response) => JSON.parse(response.text)
const post = (path, body, options = {}) => request(path, { method: 'POST', body, ...options })
// The admin and upload routes, on the application that mounts them.
const legacyRequest = (path, options) => request(path, { ...options, base: legacyUrl })
const legacyPost = (path, body) => legacyRequest(path, { method: 'POST', body })
// The first bytes of each accepted image format, followed by `rest`: the upload checks them.
const png = (rest = '') => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(rest)])
const jpeg = (rest = '') => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(rest)])
const isoImage = (brand, compatible = []) => Buffer.concat([
  Buffer.from([0, 0, 0, 16 + 4 * compatible.length]), Buffer.from(`ftyp${brand}`), Buffer.from([0, 0, 0, 0]), Buffer.from(compatible.join('')),
])
// Multipart image upload: each file is [contents, name, declared type].
const imageForm = (files) => {
  const form = new FormData()
  for (const [contents, name, type = 'image/png'] of files) form.append('images', new Blob([contents], { type }), name)
  return form
}
// An admin request as a trusted proxy would forward it for the given client address.
const forwardedFrom = (base) => (address) => request('/api/admin/sellers', { base, headers: { 'X-Forwarded-For': address } })
// Cloudinary, the one external service, answers every upload with this URL or this error.
const cloudinaryAnswers = ({ url, error }) => vi.spyOn(cloudinary.uploader, 'upload_stream').mockImplementation((_options, callback) => new Writable({
  write(_chunk, _encoding, done) { done() }, final(done) { error ? callback(error) : callback(null, { secure_url: url }); done() },
}))

beforeAll(async () => {
  // No DATABASE_URL or MONGODB_URI is consumed: this always owns its own local database.
  mongo = await MongoMemoryServer.create({ binary: { version: '7.0.24' } })
  await mongoose.connect(mongo.getUri(), { dbName: 'shazlo_tests' })
  await Promise.all([Brand.init(), Product.init(), WaitlistUser.init()])
  server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  baseUrl = `http://127.0.0.1:${server.address().port}`
  legacyServer = legacyApp.listen(0, '127.0.0.1')
  await once(legacyServer, 'listening')
  legacyUrl = `http://127.0.0.1:${legacyServer.address().port}`
})

beforeEach(async () => {
  // Never use locally configured provider credentials if a test forgets its stub.
  vi.spyOn(cloudinary.uploader, 'upload_stream').mockImplementation(() => {
    throw new Error('Unexpected Cloudinary request in test')
  })
  await Promise.all([Brand.deleteMany({}), Product.deleteMany({}), WaitlistUser.deleteMany({})])
})

afterEach(() => vi.restoreAllMocks())
afterAll(async () => {
  for (const s of [server, legacyServer]) {
    if (s) await new Promise((resolve, reject) => s.close((error) => error ? reject(error) : resolve()))
  }
  await mongoose.disconnect()
  if (mongo) await mongo.stop()
})

describe('production HTTP application', () => {
  // Starts the real server.js; the child sends the address it listens on.
  const bootServer = (env = {}) => spawn(process.execPath, ['--input-type=module', '-e', `
    import app from './app.js';
    const listen = app.listen;
    app.listen = function (...args) {
      const server = listen.apply(this, args);
      server.once('listening', () => process.send(server.address()));
      return server;
    };
    await import('./server.js');
  `], {
    cwd: fileURLToPath(new URL('../', import.meta.url)),
    env: { ...process.env, MONGODB_URI: mongo.getUri('bootstrap_tests'), PORT: '0', TRUST_PROXY: '', LEGACY_ADMIN_ENABLED: '', CORS_ORIGIN: '', RENDER: '', ...env },
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  })

  it('boots the actual server entry point against an owned database and serves health', async () => {
    const child = bootServer()
    try {
      const [address] = await once(child, 'message', { signal: AbortSignal.timeout(10_000) })
      const response = await fetch(`http://127.0.0.1:${address.port}/api/health`, { signal: AbortSignal.timeout(5000) })
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({ status: 'OK' })
      // The production composition leaves the unauthenticated admin routes off (#264).
      const admin = await fetch(`http://127.0.0.1:${address.port}/api/admin/sellers`, { signal: AbortSignal.timeout(5000) })
      expect(admin.status).toBe(404)
      expect(admin.headers.get('x-powered-by')).toBeNull()
      // Public forms allow 50 per 15 minutes, so a campus or office network sharing one address
      // is not locked out of the waitlist after a handful of sign-ups.
      const waitlist = await fetch(`http://127.0.0.1:${address.port}/api/waitlist/add`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(5000),
      })
      expect(waitlist.headers.get('ratelimit-policy')).toMatch(/q=50;\s*w=900/)
    } finally {
      if (child.exitCode === null) {
        child.kill()
        await once(child, 'exit')
      }
    }
  })

  it('listens on this machine only while the unauthenticated admin routes are on, and on every interface otherwise', async () => {
    const addressWith = async (env) => {
      const child = bootServer(env)
      try {
        const [address] = await once(child, 'message', { signal: AbortSignal.timeout(10_000) })
        return address.address
      } finally {
        if (child.exitCode === null) {
          child.kill()
          await once(child, 'exit')
        }
      }
    }
    expect(await addressWith(LEGACY)).toBe('127.0.0.1')
    expect(await addressWith({})).toMatch(/^(::|0\.0\.0\.0)$/)
  })

  // Starts server.js in a scratch directory holding only the given .env, collects stderr, and
  // waits for the process to exit.
  async function startServer({ dotenv, env = {} }) {
    const directory = await mkdtemp(path.join(tmpdir(), 'shazlo-backend-'))
    await writeFile(path.join(directory, '.env'), dotenv)
    const serverModule = new URL('../server.js', import.meta.url).href
    // dotenv never overrides a variable that is already set, even to "", so leave these out.
    const { TRUST_PROXY, RENDER, MONGODB_URI, CORS_ORIGIN, LEGACY_ADMIN_ENABLED, NODE_ENV, ...inherited } = process.env
    const child = spawn(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(serverModule)})`], {
      cwd: directory, env: { ...inherited, ...env }, stdio: ['ignore', 'ignore', 'pipe'],
    })
    let stderr = ''
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk })
    try {
      const [code] = await once(child, 'exit', { signal: AbortSignal.timeout(10_000) })
      return { code, stderr }
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill()
        await once(child, 'exit')
      }
      // Windows keeps the directory locked for a moment after the process that used it as cwd exits.
      await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
    }
  }

  it('reads TRUST_PROXY from .env and refuses to start with an unsafe value', async () => {
    const { code, stderr } = await startServer({ dotenv: `TRUST_PROXY=true\nMONGODB_URI=${mongo.getUri('dotenv_tests')}\n` })
    expect(code).not.toBe(0)
    expect(stderr).toMatch(/TRUST_PROXY=true would trust a client-supplied X-Forwarded-For/)
    // dotenv 17+ logs each file it loads unless told to be quiet; keep the service's stderr to errors.
    expect(stderr).not.toMatch(/injected env|\.env/)
  })

  it('refuses to start with the unauthenticated admin routes on and no CORS allow-list', async () => {
    const { code, stderr } = await startServer({ dotenv: `LEGACY_ADMIN_ENABLED=true\nMONGODB_URI=${mongo.getUri('dotenv_tests')}\n` })
    expect(code).not.toBe(0)
    expect(stderr).toMatch(/LEGACY_ADMIN_ENABLED=true needs CORS_ORIGIN/)
  })

  it('refuses to start on Render without TRUST_PROXY, rather than give every visitor one budget', async () => {
    const { code, stderr } = await startServer({ dotenv: `MONGODB_URI=${mongo.getUri('dotenv_tests')}\n`, env: { RENDER: 'true' } })
    expect(code).not.toBe(0)
    expect(stderr).toMatch(/TRUST_PROXY is not set/)
    expect(stderr).not.toMatch(/injected env|\.env/)
  })

  it.each([
    ['on Render', { RENDER: 'true', TRUST_PROXY: '2' }],
    ['with NODE_ENV=production', { NODE_ENV: 'production' }],
  ])('refuses to start %s with the unauthenticated admin routes on', async (_where, env) => {
    const { code, stderr } = await startServer({
      dotenv: `LEGACY_ADMIN_ENABLED=true\nCORS_ORIGIN=http://localhost:5173\nMONGODB_URI=${mongo.getUri('dotenv_tests')}\n`, env,
    })
    expect(code).not.toBe(0)
    expect(stderr).toMatch(/LEGACY_ADMIN_ENABLED=true is for local development/)
  })

  it.each([
    ['on Render, unset', { RENDER: 'true', TRUST_PROXY: '2' }, /CORS_ORIGIN is not set/],
    ['on Render, listing nothing', { RENDER: 'true', TRUST_PROXY: '2', CORS_ORIGIN: ' , ' }, /CORS_ORIGIN lists no origins/],
    ['with NODE_ENV=production, unset', { NODE_ENV: 'production' }, /CORS_ORIGIN is not set/],
  ])('refuses to start a deployed server that would answer every website (%s)', async (_where, env, message) => {
    const { code, stderr } = await startServer({ dotenv: `MONGODB_URI=${mongo.getUri('dotenv_tests')}\n`, env })
    expect(code).not.toBe(0)
    expect(stderr).toMatch(message)
  })

  it('starts a deployed server that lists its origins', async () => {
    const child = bootServer({ RENDER: 'true', TRUST_PROXY: '2', NODE_ENV: 'production', CORS_ORIGIN: 'https://shazlo.store' })
    try {
      const [address] = await once(child, 'message', { signal: AbortSignal.timeout(10_000) })
      const response = await fetch(`http://127.0.0.1:${address.port}/api/health`, { headers: { Origin: 'https://shazlo.store' }, signal: AbortSignal.timeout(5000) })
      expect(response.headers.get('access-control-allow-origin')).toBe('https://shazlo.store')
    } finally {
      if (child.exitCode === null) {
        child.kill()
        await once(child, 'exit')
      }
    }
  })

  it('serves health through the actual middleware stack', async () => {
    const response = await request('/api/health')
    expect(response.status).toBe(200)
    expect(json(response)).toMatchObject({ status: 'OK', uptime: expect.any(Number) })
    expect(Number.isNaN(Date.parse(json(response).timestamp))).toBe(false)
    expect(response.headers.get('access-control-allow-origin')).toBe('*')
  })

  it('returns JSON for unknown routes', async () => {
    const response = await request('/api/does-not-exist')
    expect(response.status).toBe(404)
    expect(json(response)).toEqual({ message: 'Route not found' })
  })

  it.each([
    ['GET', '/'],
    ['GET', '/api/does/not/exist'],
    ['POST', '/api/does-not-exist'],
    ['DELETE', '/elsewhere/entirely'],
  ])('returns the JSON 404 for %s %s at any depth and for any method', async (method, path) => {
    const response = await request(path, { method })
    expect(response.status).toBe(404)
    expect(json(response)).toEqual({ message: 'Route not found' })
  })

  it('rejects malformed JSON before any waitlist write', async () => {
    const response = await request('/api/waitlist/add', { method: 'POST', raw: '{bad json' })
    expect(response.status).toBe(400)
    // JSON from the application's error handler, not Express's HTML page with a stack trace.
    expect(response.headers.get('content-type')).toMatch(/application\/json/)
    expect(Object.keys(json(response))).toEqual(['message'])
    expect(response.text).not.toMatch(/node_modules|\n\s+at /)
    expect(await WaitlistUser.countDocuments()).toBe(0)
  })

  it('rejects oversized JSON before any waitlist write', async () => {
    const response = await post('/api/waitlist/add', { ...waitlistInput(), name: 'a'.repeat(10 * 1024 * 1024) })
    expect(response.status).toBe(413)
    expect(await WaitlistUser.countDocuments()).toBe(0)
  })
})

describe('request size limits', () => {
  it('limits form bodies to 100 KB', async () => {
    const response = await post('/api/waitlist/add', { ...waitlistInput(), name: 'a'.repeat(101 * 1024) })
    expect(response.status).toBe(413)
    expect(json(response)).toEqual({ message: 'request entity too large' })
    expect(await WaitlistUser.countDocuments()).toBe(0)
  })

  // Any website can make a visitor's browser post these content types without asking first (no
  // CORS preflight), so CORS_ORIGIN cannot stop a page elsewhere from filling the forms. The app
  // sends only JSON, which needs a preflight, so none of them is read.
  it.each([
    ['application/x-www-form-urlencoded', 'name=Eve&email=eve%40example.test&gender=Female&city=Delhi'],
    ['text/plain', JSON.stringify({ name: 'Eve', email: 'eve@example.test', gender: 'Female', city: 'Delhi' })],
    ['multipart/form-data; boundary=edge', '--edge\r\nContent-Disposition: form-data; name="name"\r\n\r\nEve\r\n--edge--\r\n'],
  ])('does not read a waitlist sign-up sent as %s', async (type, raw) => {
    const response = await request('/api/waitlist/add', { method: 'POST', raw, headers: { 'Content-Type': type } })
    expect(response.status).toBe(400)
    expect(json(response)).toEqual({ error: 'All fields are required' })
    expect(await WaitlistUser.countDocuments()).toBe(0)
  })

  it('does not read a brand registration sent as a urlencoded form', async () => {
    const raw = 'brand_name=Kalki&founder_contact=Kiran&product_type=clothing&phone=1&email=k%40example.test&price_range[min]=1&price_range[max]=2'
    const response = await request('/api/register-brand', { method: 'POST', raw, headers: { 'Content-Type': 'application/x-www-form-urlencoded' } })
    expect(response.status).toBe(400)
    expect(json(response)).toEqual({ message: 'Missing required fields' })
    expect(await Brand.countDocuments()).toBe(0)
  })

  it('allows a catalog upload larger than the form limit', async () => {
    const seller = await Brand.create(brandInput())
    const products = Array.from({ length: 300 }, (_, i) => productInput({ productId: `KS-${i}`, description: 'd'.repeat(500) }))
    const body = { sellerId: seller.id, products }
    expect(JSON.stringify(body).length).toBeGreaterThan(100 * 1024)
    const response = await legacyPost('/api/upload/products', body)
    expect(response.status).toBe(200)
    expect(await Product.countDocuments()).toBe(300)
  })

  it.each(['image/jpeg', 'image/heic'])('accepts a %s photo', async (type) => {
    cloudinaryAnswers({ url: 'https://images.example.test/photo' })
    const contents = type === 'image/heic' ? isoImage('heic', ['mif1', 'heic']) : jpeg('photo')
    const response = await fetch(`${legacyUrl}/api/upload/images`, { method: 'POST', body: imageForm([[contents, 'photo', type]]) })
    expect(response.status).toBe(200)
  })

  it.each(['application/octet-stream', ''])('accepts an iPhone photo named .heic that the browser sends as %j', async (type) => {
    cloudinaryAnswers({ url: 'https://images.example.test/photo' })
    const response = await fetch(`${legacyUrl}/api/upload/images`, { method: 'POST', body: imageForm([[isoImage('heic'), 'IMG_0001.HEIC', type]]) })
    expect(response.status).toBe(200)
  })

  it('still refuses an unnamed binary that is not a .heic or .heif file', async () => {
    const response = await fetch(`${legacyUrl}/api/upload/images`, {
      method: 'POST', body: imageForm([['MZ', 'setup.exe', 'application/octet-stream']]),
    })
    expect(response.status).toBe(415)
  })

  it('refuses an SVG, which can carry script', async () => {
    const response = await fetch(`${legacyUrl}/api/upload/images`, {
      method: 'POST', body: imageForm([['<svg onload="alert(1)"/>', 'logo.svg', 'image/svg+xml']]),
    })
    expect(response.status).toBe(415)
  })

  // The declared type is the client's word: an SVG (which can carry script) or a PDF sent as
  // image/png or image/jpeg passed it, and Cloudinary stores both.
  it.each([
    ['an SVG declared as PNG', '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>', 'logo.png', 'image/png'],
    ['a PDF declared as JPEG', '%PDF-1.7\n%', 'invoice.jpg', 'image/jpeg'],
    ['an HTML page declared as WebP', '<!doctype html><script>alert(1)</script>', 'page.webp', 'image/webp'],
    ['a text file named .heic', 'not a photo', 'IMG_0002.HEIC', 'application/octet-stream'],
    ['an MP4 video declared as HEIC', isoImage('isom', ['mp41']), 'clip.heic', 'image/heic'],
    ['an empty file', '', 'empty.png', 'image/png'],
  ])('refuses %s before contacting Cloudinary', async (_label, contents, name, type) => {
    const upload = vi.spyOn(cloudinary.uploader, 'upload_stream')
    const response = await fetch(`${legacyUrl}/api/upload/images`, { method: 'POST', body: imageForm([[contents, name, type]]) })
    expect(response.status).toBe(415)
    expect((await response.json()).message).toMatch(/image\/jpeg/)
    expect(upload).not.toHaveBeenCalled()
  })

  it.each([
    ['PNG', png(), 'image/png'], ['JPEG', jpeg(), 'image/jpeg'], ['GIF', Buffer.from('GIF89a....'), 'image/gif'],
    ['WebP', Buffer.concat([Buffer.from('RIFF'), Buffer.from([0, 0, 0, 0]), Buffer.from('WEBPVP8 ')]), 'image/webp'],
    ['AVIF', isoImage('avif'), 'image/avif'], ['HEIF', isoImage('mif1', ['heic']), 'image/heif'],
  ])('accepts a %s by its first bytes', async (_label, contents, type) => {
    cloudinaryAnswers({ url: 'https://images.example.test/photo' })
    const response = await fetch(`${legacyUrl}/api/upload/images`, { method: 'POST', body: imageForm([[contents, 'photo', type]]) })
    expect(response.status).toBe(200)
  })

  it('uploads nothing when one file of a batch is not an image', async () => {
    const upload = vi.spyOn(cloudinary.uploader, 'upload_stream')
    const response = await fetch(`${legacyUrl}/api/upload/images`, {
      method: 'POST', body: imageForm([[png('first'), 'first.png'], ['<svg/>', 'second.png']]),
    })
    expect(response.status).toBe(415)
    expect(upload).not.toHaveBeenCalled()
  })

  it('rejects a file that does not declare an allowed image type', async () => {
    const upload = vi.spyOn(cloudinary.uploader, 'upload_stream')
    const response = await fetch(`${legacyUrl}/api/upload/images`, {
      method: 'POST', body: imageForm([['<script>', 'page.html', 'text/html']]),
    })
    expect(response.status).toBe(415)
    expect((await response.json()).message).toMatch(/image\/jpeg/)
    expect(upload).not.toHaveBeenCalled()
  })

  it('rejects an image over 5 MB', async () => {
    const upload = vi.spyOn(cloudinary.uploader, 'upload_stream')
    const response = await fetch(`${legacyUrl}/api/upload/images`, {
      method: 'POST', body: imageForm([[new Uint8Array(5 * 1024 * 1024 + 1), 'large.png']]),
    })
    expect(response.status).toBe(413)
    expect(await response.json()).toEqual({ message: 'Each image must be at most 5 MB' })
    expect(upload).not.toHaveBeenCalled()
  })

  it('rejects more than 20 images in one request', async () => {
    const upload = vi.spyOn(cloudinary.uploader, 'upload_stream')
    const files = Array.from({ length: 21 }, (_, i) => [`image ${i}`, `${i}.png`])
    const response = await fetch(`${legacyUrl}/api/upload/images`, { method: 'POST', body: imageForm(files) })
    expect(response.status).toBe(413)
    expect(await response.json()).toEqual({ message: 'At most 20 images per request' })
    expect(upload).not.toHaveBeenCalled()
  })

  it.each([
    ['more than 10 text fields', Array.from({ length: 11 }, (_, i) => [`note${i}`, 'x'])],
    ['a text field over 100 KB', [['note', 'x'.repeat(100 * 1024 + 1)]]],
  ])('rejects an image upload with %s before contacting Cloudinary', async (_label, fields) => {
    const upload = vi.spyOn(cloudinary.uploader, 'upload_stream')
    const form = imageForm([['image', 'image.png']])
    for (const [name, value] of fields) form.append(name, value)
    const response = await fetch(`${legacyUrl}/api/upload/images`, { method: 'POST', body: form })
    expect(response.status).toBe(413)
    expect(upload).not.toHaveBeenCalled()
  })

  it('answers a truncated multipart body with 400, not 500', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const upload = vi.spyOn(cloudinary.uploader, 'upload_stream')
    const response = await legacyRequest('/api/upload/images', {
      method: 'POST',
      headers: { 'Content-Type': 'multipart/form-data; boundary=edge' },
      raw: '--edge\r\nContent-Disposition: form-data; name="images"; filename="a.png"\r\nContent-Type: image/png\r\n\r\nabc',
    })
    expect(response.status).toBe(400)
    expect(json(response)).toEqual({ message: 'Malformed multipart body' })
    expect(upload).not.toHaveBeenCalled()
  })

  it('rejects files sent under another field name', async () => {
    const form = new FormData()
    form.append('other', new Blob(['image'], { type: 'image/png' }), 'image.png')
    const response = await fetch(`${legacyUrl}/api/upload/images`, { method: 'POST', body: form })
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ message: 'Invalid upload: send images in the multipart field "images"' })
  })

  it.each([
    [{ sellerId: { $gt: '' }, products: [{}] }, 'Invalid sellerId'],
    [{ sellerId: 'seller-1', products: [{}] }, 'Invalid sellerId'],
    [{ sellerId: '507f1f77bcf86cd799439011', products: { name: 'Shirt' } }, 'Products must be a list of 1 to 1000 objects'],
    [{ sellerId: '507f1f77bcf86cd799439011', products: ['Shirt'] }, 'Products must be a list of 1 to 1000 objects'],
    [{ sellerId: '507f1f77bcf86cd799439011', products: [null] }, 'Products must be a list of 1 to 1000 objects'],
    [{ sellerId: '507f1f77bcf86cd799439011', products: [] }, 'Products must be a list of 1 to 1000 objects'],
  ])('rejects the catalog upload %j', async (body, message) => {
    const response = await legacyPost('/api/upload/products', body)
    expect(response.status).toBe(400)
    expect(json(response)).toEqual({ message })
    expect(await Product.countDocuments()).toBe(0)
  })

  it('rejects a catalog of more than 1000 products', async () => {
    const seller = await Brand.create(brandInput())
    const products = Array.from({ length: 1001 }, (_, i) => ({ productId: `KS-${i}` }))
    const response = await legacyPost('/api/upload/products', { sellerId: seller.id, products })
    expect(response.status).toBe(400)
    expect(await Product.countDocuments()).toBe(0)
  })
})

// The same answer for a new address and a repeated one: a different one tells a stranger who signed up.
const ON_THE_WAITLIST = { message: 'You are on the waitlist' }

describe('waitlist persistence and duplicates', () => {
  it('persists normalized user fields and timestamps', async () => {
    const response = await post('/api/waitlist/add', { ...waitlistInput(), name: ' Asha ', email: 'ASHA@example.test', city: ' Delhi ' })
    expect(response.status).toBe(201)
    expect(json(response)).toEqual(ON_THE_WAITLIST)
    const saved = await WaitlistUser.findOne().lean()
    expect(saved).toMatchObject({ name: 'Asha', email: 'asha@example.test', city: 'Delhi', gender: 'Female' })
    expect(saved.createdAt).toBeInstanceOf(Date)
  })

  it.each(['name', 'email', 'gender', 'city'])('rejects missing %s without writing', async (field) => {
    const input = waitlistInput()
    delete input[field]
    const response = await post('/api/waitlist/add', input)
    expect(response.status).toBe(400)
    expect(json(response)).toEqual({ error: 'All fields are required' })
    expect(await WaitlistUser.countDocuments()).toBe(0)
  })

  it('makes repeated registration idempotent, answers it like a new one and keeps the original name', async () => {
    const first = await post('/api/waitlist/add', waitlistInput())
    expect(first.status).toBe(201)
    const response = await post('/api/waitlist/add', { ...waitlistInput(), name: 'Other' })
    expect(response.status).toBe(first.status)
    expect(response.text).toBe(first.text)
    expect(await WaitlistUser.countDocuments()).toBe(1)
    expect((await WaitlistUser.findOne().lean()).name).toBe('Asha')
  })

  it('enforces the unique email index across concurrent database writes', async () => {
    const results = await Promise.allSettled([
      WaitlistUser.create(waitlistInput()), WaitlistUser.create(waitlistInput()),
    ])
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
    expect(results.find((result) => result.status === 'rejected').reason.code).toBe(11000)
    expect(await WaitlistUser.countDocuments()).toBe(1)
  })

  it('answers the loser of a sign-up race like the winner, not as a server error', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    // Both requests pass the duplicate check before either is stored: the unique index decides.
    vi.spyOn(WaitlistUser, 'findOne').mockResolvedValue(null)
    const responses = await Promise.all([post('/api/waitlist/add', waitlistInput()), post('/api/waitlist/add', waitlistInput())])
    expect(responses.map((response) => response.status)).toEqual([201, 201])
    expect(responses.map(json)).toEqual([ON_THE_WAITLIST, ON_THE_WAITLIST])
    expect(logged).not.toHaveBeenCalled()
    expect(await WaitlistUser.countDocuments()).toBe(1)
  })

  it('never answers 500 to the same sign-up sent several times at once', async () => {
    const statuses = await Promise.all(Array.from({ length: 8 }, () =>
      post('/api/waitlist/add', waitlistInput()).then((response) => response.status)))
    expect(statuses).toEqual(Array(8).fill(201))
    expect(await WaitlistUser.countDocuments()).toBe(1)
  })

  it('declares the unique email index once', () => {
    // Declared twice, Mongoose warns about a duplicate index on every start.
    const emailIndexes = WaitlistUser.schema.indexes().filter(([fields]) => Object.keys(fields).includes('email'))
    expect(emailIndexes).toEqual([[{ email: 1 }, expect.objectContaining({ unique: true })]])
  })

  it.each(['name', 'gender', 'city'])('treats a %s of only spaces as missing, not as a server error', async (field) => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    const response = await post('/api/waitlist/add', { ...waitlistInput(), [field]: ' \t ' })
    expect(response.status).toBe(400)
    expect(json(response)).toEqual({ error: 'All fields are required' })
    expect(logged).not.toHaveBeenCalled()
    expect(await WaitlistUser.countDocuments()).toBe(0)
  })

  it('answers a validation failure in the database layer with 400 and logs nothing', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(WaitlistUser, 'create').mockRejectedValue(new mongoose.Error.ValidationError())
    const response = await post('/api/waitlist/add', waitlistInput())
    expect(response.status).toBe(400)
    expect(json(response)).toEqual({ error: 'Invalid sign-up' })
    expect(logged).not.toHaveBeenCalled()
  })

  const waitlistLimits = [['name', 100], ['gender', 50], ['city', 100]]

  it.each(waitlistLimits)('refuses a 10,000-character %s and stores nothing', async (field, limit) => {
    const response = await post('/api/waitlist/add', { ...waitlistInput(), [field]: 'a'.repeat(10_000) })
    expect(response.status).toBe(400)
    expect(json(response)).toEqual({ error: `${field} must be at most ${limit} characters` })
    expect(await WaitlistUser.countDocuments()).toBe(0)
  })

  it.each(waitlistLimits)('accepts a %s of exactly %i characters and refuses one more', async (field, limit) => {
    expect((await post('/api/waitlist/add', { ...waitlistInput(), [field]: 'a'.repeat(limit + 1) })).status).toBe(400)
    expect((await post('/api/waitlist/add', { ...waitlistInput(), [field]: ` ${'a'.repeat(limit)} ` })).status).toBe(201)
    expect((await WaitlistUser.findOne().lean())[field]).toHaveLength(limit)
  })

  it('returns a generic failure when persistence is unavailable', async () => {
    vi.spyOn(WaitlistUser, 'findOne').mockRejectedValue(new Error('private connection details'))
    const response = await post('/api/waitlist/add', waitlistInput())
    expect(response.status).toBe(500)
    expect(json(response)).toEqual({ error: 'Server error' })
    expect(await WaitlistUser.countDocuments()).toBe(0)
  })
})

describe('brand registration', () => {
  it('creates a pending brand and normalizes contact fields', async () => {
    const response = await post('/api/register-brand', { ...brandInput(), email: ' KIRAN@example.test ' })
    expect(response.status).toBe(201)
    expect(json(response).brand).toMatchObject({ status: 'pending', email: 'kiran@example.test' })
    expect(await Brand.countDocuments()).toBe(1)
  })

  it.each(['brand_name', 'founder_contact', 'product_type', 'phone', 'email', 'price_range'])('rejects missing %s without writing', async (field) => {
    const input = brandInput()
    delete input[field]
    const response = await post('/api/register-brand', input)
    expect(response.status).toBe(400)
    expect(json(response)).toEqual({ message: 'Missing required fields' })
    expect(await Brand.countDocuments()).toBe(0)
  })

  it('does not accept a caller-supplied approval status', async () => {
    const response = await post('/api/register-brand', { ...brandInput(), status: 'approved' })
    expect(response.status).toBe(201)
    expect((await Brand.findOne().lean()).status).toBe('pending')
  })

  it.each(['brand_name', 'founder_contact', 'website_or_instagram', 'product_type', 'phone', 'email'])(
    'answers a %s sent as an object or a list with 400, not a database error', async (field) => {
      const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
      for (const value of [{ name: 'Kalki' }, ['Kalki']]) {
        const response = await post('/api/register-brand', { ...brandInput(), [field]: value })
        expect(response.status).toBe(400)
        expect(json(response)).toEqual({ message: 'All fields must be text' })
      }
      expect(logged).not.toHaveBeenCalled()
      expect(await Brand.countDocuments()).toBe(0)
    })

  it.each(['brand_name', 'founder_contact', 'product_type', 'phone'])('treats a %s of only spaces as missing', async (field) => {
    const response = await post('/api/register-brand', { ...brandInput(), [field]: '   ' })
    expect(response.status).toBe(400)
    expect(json(response)).toEqual({ message: 'Missing required fields' })
    expect(await Brand.countDocuments()).toBe(0)
  })

  it('accepts an empty website or Instagram link, which the form sends when it is left blank', async () => {
    expect((await post('/api/register-brand', { ...brandInput(), website_or_instagram: '' })).status).toBe(201)
  })

  it('accepts a price range that starts at 0', async () => {
    const response = await post('/api/register-brand', { ...brandInput(), price_range: { min: 0, max: 100 } })
    expect(response.status).toBe(201)
    expect((await Brand.findOne().lean()).price_range).toEqual({ min: 0, max: 100 })
  })

  it.each([
    ['a minimum above the maximum', { min: 5000, max: 100 }],
    ['a negative price', { min: -1, max: 100 }],
    ['prices written as text', { min: '500', max: '5000' }],
    ['a price that is not a number', { min: true, max: 100 }],
    ['a list', [500, 5000]],
  ])('rejects %s', async (_label, price_range) => {
    const response = await post('/api/register-brand', { ...brandInput(), price_range })
    expect(response.status).toBe(400)
    expect(json(response)).toEqual({ message: 'Invalid price range' })
    expect(await Brand.countDocuments()).toBe(0)
  })

  it('rejects an infinite price (1e400 in the JSON)', async () => {
    const raw = JSON.stringify({ ...brandInput(), price_range: { min: 100, max: 1 } }).replace('"max":1}', '"max":1e400}')
    expect(raw).toContain('"max":1e400')
    const response = await request('/api/register-brand', { method: 'POST', raw })
    expect(response.status).toBe(400)
    expect(json(response)).toEqual({ message: 'Invalid price range' })
    expect(await Brand.countDocuments()).toBe(0)
  })

  it.each(['x', 'kiran@', 'kiran example.test', `${'a'.repeat(250)}@example.test`])('rejects the email %j', async (email) => {
    const response = await post('/api/register-brand', { ...brandInput(), email })
    expect(response.status).toBe(400)
    expect(json(response)).toEqual({ message: 'Please provide a valid email address' })
    expect(await Brand.countDocuments()).toBe(0)
  })

  it('answers a validation failure in the database layer with 400 and logs no stack', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(Brand, 'create').mockRejectedValue(new mongoose.Error.ValidationError())
    const response = await post('/api/register-brand', brandInput())
    expect(response.status).toBe(400)
    expect(json(response)).toEqual({ message: 'Invalid brand registration' })
    expect(logged).not.toHaveBeenCalled()
  })

  it('still answers an unexpected failure with a generic 500', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(Brand, 'create').mockRejectedValue(new Error('private connection details'))
    const response = await post('/api/register-brand', brandInput())
    expect(response.status).toBe(500)
    expect(json(response)).toEqual({ message: 'Failed to register brand' })
  })

  // The longest value each field accepts: room for any real brand, but not for pages of text.
  const brandLimits = [['brand_name', 100], ['founder_contact', 254], ['website_or_instagram', 300], ['product_type', 100], ['phone', 40]]

  it.each(brandLimits)('refuses a 10,000-character %s and stores nothing', async (field, limit) => {
    const response = await post('/api/register-brand', { ...brandInput(), [field]: 'a'.repeat(10_000) })
    expect(response.status).toBe(400)
    expect(json(response)).toEqual({ message: `${field} must be at most ${limit} characters` })
    expect(await Brand.countDocuments()).toBe(0)
  })

  it.each(brandLimits)('accepts a %s of exactly %i characters and refuses one more', async (field, limit) => {
    expect((await post('/api/register-brand', { ...brandInput(), [field]: 'a'.repeat(limit + 1) })).status).toBe(400)
    // Measured after trimming, as stored.
    expect((await post('/api/register-brand', { ...brandInput(), [field]: ` ${'a'.repeat(limit)} ` })).status).toBe(201)
    expect((await Brand.findOne().lean())[field]).toHaveLength(limit)
  })

  it('refuses a repeat registration with the same email with 409, and keeps the first unchanged', async () => {
    expect((await post('/api/register-brand', brandInput())).status).toBe(201)
    // A correction sent through the form again (a new phone number) is not stored: the form must
    // say so rather than claim success.
    const response = await post('/api/register-brand', { ...brandInput(), phone: '+911234567890', email: '  KIRAN@Example.test ' })
    expect(response.status).toBe(409)
    // It says the address is registered (as the waitlist does), and nothing about that brand.
    expect(json(response)).toEqual({ message: 'This email is already registered', alreadyRegistered: true })
    expect(await Brand.countDocuments()).toBe(1)
    expect((await Brand.findOne().lean()).phone).toBe('+919876543210')
  })

  it('keeps one brand when the same registration arrives several times at once', async () => {
    const statuses = await Promise.all(Array.from({ length: 5 }, () =>
      post('/api/register-brand', brandInput()).then((response) => response.status)))
    expect(statuses.sort()).toEqual([201, 409, 409, 409, 409])
    expect(await Brand.countDocuments()).toBe(1)
  })
})

describe('catalog upload and moderation persistence (routes mounted with LEGACY_ADMIN_ENABLED=true)', () => {
  it.each([{ products: [] }, { sellerId: '507f1f77bcf86cd799439011' }])('rejects an incomplete upload without creating products', async (body) => {
    const response = await legacyPost('/api/upload/products', body)
    expect(response.status).toBe(400)
    expect(await Product.countDocuments()).toBe(0)
  })

  it('assigns the requested seller to each product and defaults to pending', async () => {
    const seller = await Brand.create(brandInput())
    const response = await legacyPost('/api/upload/products', {
      sellerId: seller.id, products: [productInput({ sellerId: new mongoose.Types.ObjectId() }), productInput({ productId: 'KS-002' })],
    })
    expect(response.status).toBe(200)
    expect(json(response).products).toHaveLength(2)
    const saved = await Product.find().lean()
    expect(saved.every((product) => String(product.sellerId) === seller.id && product.status === 'pending')).toBe(true)
  })

  it('cannot bypass moderation by uploading approval fields in the catalog', async () => {
    const seller = await Brand.create(brandInput())
    const response = await legacyPost('/api/upload/products', {
      sellerId: seller.id,
      products: [productInput({ status: 'approved', approvedBy: seller.id, approvedAt: '2020-01-01T00:00:00Z' })],
    })
    expect(response.status).toBe(200)
    const saved = await Product.findOne().lean()
    expect(saved.status).toBe('pending')
    expect(saved.approvedBy).toBeUndefined()
    expect(saved.approvedAt).toBeUndefined()
  })

  it('answers a validation failure with 400 and inserts no product of the batch', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    const seller = await Brand.create(brandInput())
    const response = await legacyPost('/api/upload/products', {
      sellerId: seller.id, products: [productInput(), productInput({ name: undefined })],
    })
    expect(response.status).toBe(400)
    expect(json(response)).toEqual({ message: 'Invalid product data' })
    expect(logged).not.toHaveBeenCalled()
    expect(await Product.countDocuments()).toBe(0)
  })

  it('keeps only the catalog columns of each row: the id and upload time are the server\'s', async () => {
    const seller = await Brand.create(brandInput())
    const _id = new mongoose.Types.ObjectId().toString()
    const earliest = Date.now()
    const response = await legacyPost('/api/upload/products', {
      sellerId: seller.id, products: [productInput({ _id, uploadedAt: '2000-01-01T00:00:00Z', __v: 7, extra: 'x'.repeat(1000) })],
    })
    expect(response.status).toBe(200)
    const saved = await Product.findOne().lean()
    expect(String(saved._id)).not.toBe(_id)
    expect(saved.uploadedAt.getTime()).toBeGreaterThanOrEqual(earliest)
    expect(saved.__v).toBe(0)
    expect(saved.extra).toBeUndefined()
  })

  it('cannot overwrite or collide with an existing product by sending its id', async () => {
    const seller = await Brand.create(brandInput())
    const existing = await Product.create(productInput({ sellerId: seller.id, status: 'approved' }))
    const response = await legacyPost('/api/upload/products', { sellerId: seller.id, products: [productInput({ _id: existing.id, name: 'Replaced' })] })
    expect(response.status).toBe(200)
    expect(await Product.findById(existing.id).lean()).toMatchObject({ name: 'Cotton shirt', status: 'approved' })
    expect(await Product.countDocuments()).toBe(2)
  })

  // What app/src/components/CatalogUpload.jsx sends for its own template's sample row.
  it('saves every column the seller screen sends', async () => {
    const seller = await Brand.create(brandInput())
    const row = {
      productId: 'SHZ001', name: 'Sample Shirts', category: 'Shirts', subcategory: 'Shirts Subcategory', brand: 'Sample Brand',
      description: 'Description for Shirts', price: 1299, discount: 10, stock: 25, color: 'Red', size: 'M', material: 'Cotton',
      gender: 'Men', imageUrl1: 'https://images.example.test/1.png', imageUrl2: 'link', imageUrl3: 'link', weight: 350, returnable: 'Yes',
    }
    const response = await legacyPost('/api/upload/products', { products: [row], sellerId: seller.id })
    expect(response.status).toBe(200)
    expect(await Product.findOne().lean()).toMatchObject({ ...row, sellerId: new mongoose.Types.ObjectId(seller.id), status: 'pending' })
  })

  it('filters products by seller and populates the seller email', async () => {
    const seller = await Brand.create(brandInput())
    const other = await Brand.create({ ...brandInput(), email: 'other@example.test' })
    await Product.create([productInput({ sellerId: seller.id }), productInput({ sellerId: other.id, productId: 'OTHER' })])
    const response = await legacyRequest(`/api/admin/products/${seller.id}`)
    expect(response.status).toBe(200)
    expect(json(response).products).toHaveLength(1)
    expect(json(response).products[0]).toMatchObject({ productId: 'KS-001', sellerId: { _id: seller.id, email: 'kiran@example.test' } })
  })

  it('lists registered sellers and the complete product catalog', async () => {
    const seller = await Brand.create(brandInput())
    await Product.create(productInput({ sellerId: seller.id }))
    expect(json(await legacyRequest('/api/admin/sellers')).sellers).toHaveLength(1)
    expect(json(await legacyRequest('/api/admin/products')).products).toHaveLength(1)
  })

  it('persists approval status, reviewer and decision time, then rejection', async () => {
    // Mongoose 9 deprecates the `new` option of findOneAndUpdate; the routes ask for the updated
    // document with returnDocument instead, so moderation does not log a warning per request.
    const warn = vi.spyOn(process, 'emitWarning')
    const seller = await Brand.create(brandInput())
    const reviewer = new mongoose.Types.ObjectId()
    const product = await Product.create(productInput({ sellerId: seller.id }))
    const earliest = Date.now()
    const response = await legacyRequest(`/api/admin/products/${product.id}/approve`, { method: 'PUT', body: { adminId: reviewer.toString() } })
    expect(response.status).toBe(200)
    expect(json(response).product.status).toBe('approved')
    const approved = await Product.findById(product.id).lean()
    expect(approved.status).toBe('approved')
    expect(String(approved.approvedBy)).toBe(reviewer.toString())
    expect(approved.approvedAt.getTime()).toBeGreaterThanOrEqual(earliest)
    expect(approved.approvedAt.getTime()).toBeLessThanOrEqual(Date.now())
    const rejection = await legacyRequest(`/api/admin/products/${product.id}/reject`, { method: 'PUT' })
    expect(rejection.status).toBe(200)
    expect(json(rejection).product.status).toBe('rejected')
    expect((await Product.findById(product.id).lean()).status).toBe('rejected')
    expect(warn.mock.calls.map(([message]) => String(message)).filter((message) => message.includes('deprecated'))).toEqual([])
  })

  it.each(['approve', 'reject'])('returns 404 for %s of a missing product without creating one', async (action) => {
    const response = await legacyRequest(`/api/admin/products/${new mongoose.Types.ObjectId()}/${action}`, { method: 'PUT', body: {} })
    expect(response.status).toBe(404)
    expect(json(response)).toEqual({ message: 'Product not found' })
    expect(await Product.countDocuments()).toBe(0)
  })

  it('rejects a missing image before contacting Cloudinary', async () => {
    const upload = vi.spyOn(cloudinary.uploader, 'upload_stream')
    const response = await legacyPost('/api/upload/images', {})
    expect(response.status).toBe(400)
    expect(upload).not.toHaveBeenCalled()
  })

  it('parses real multipart bytes and returns provider URLs in file order', async () => {
    const bytes = []
    vi.spyOn(cloudinary.uploader, 'upload_stream').mockImplementation((options, callback) => {
      // Cloudinary checks the format it detects as well, and refuses SVG, PDF and the rest.
      expect(options).toEqual({ folder: 'shazlo_catalog', allowed_formats: ['jpg', 'png', 'webp', 'gif', 'avif', 'heic', 'heif'] })
      // Each file's text after the 8-byte PNG signature.
      return new Writable({ write(chunk, _encoding, done) { bytes.push(chunk.subarray(8).toString()); done() }, final(done) {
        callback(null, { secure_url: `https://images.example.test/${bytes.at(-1)}` }); done()
      } })
    })
    const form = new FormData()
    form.append('images', new Blob([png('first')], { type: 'image/png' }), 'first.png')
    form.append('images', new Blob([png('second')], { type: 'image/png' }), 'second.png')
    const response = await fetch(`${legacyUrl}/api/upload/images`, { method: 'POST', body: form })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ urls: ['https://images.example.test/first', 'https://images.example.test/second'] })
    expect(bytes).toEqual(['first', 'second'])
  })

  it('returns an upload failure when the provider rejects an image', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(cloudinary.uploader, 'upload_stream').mockImplementation((_options, callback) => new Writable({
      write(_chunk, _encoding, done) { done() }, final(done) { callback(new Error('provider unavailable')); done() },
    }))
    const form = new FormData()
    form.append('images', new Blob([png()], { type: 'image/png' }), 'image.png')
    const response = await fetch(`${legacyUrl}/api/upload/images`, { method: 'POST', body: form })
    expect(response.status).toBe(500)
    expect(await response.json()).toMatchObject({ message: 'Upload failed' })
  })
})

describe('requests without a body (Express 5 leaves req.body undefined)', () => {
  // fetch always sends Content-Length: 0, which body-parser parses to {}. A request with neither
  // Content-Length nor Transfer-Encoding (curl -X POST, for one) is the case that reaches the handler
  // with req.body undefined, so write it by hand.
  async function bodiless(method, path, base = baseUrl) {
    const { port } = new URL(base)
    const socket = net.connect(Number(port), '127.0.0.1')
    let raw = ''
    socket.setEncoding('utf8').on('data', (chunk) => { raw += chunk })
    socket.write(`${method} ${path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n`)
    await once(socket, 'end')
    const [head, text] = raw.split('\r\n\r\n')
    return { status: Number(head.split(' ')[1]), text }
  }

  it.each([
    ['POST', '/api/waitlist/add', { error: 'All fields are required' }],
    ['POST', '/api/register-brand', { message: 'Missing required fields' }],
  ])('answers %s %s with 400', async (method, path, body) => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const response = await bodiless(method, path)
    expect(response.status).toBe(400)
    expect(json(response)).toEqual(body)
  })

  it('approves a product when the optional approver is left out', async () => {
    const seller = await Brand.create(brandInput())
    const product = await Product.create(productInput({ sellerId: seller.id }))
    const response = await bodiless('PUT', `/api/admin/products/${product.id}/approve`, legacyUrl)
    expect(response.status).toBe(200)
    expect((await Product.findById(product.id).lean()).status).toBe('approved')
  })
})

describe('NoSQL injection (CodeQL js/sql-injection)', () => {
  const operators = [{ $gt: '' }, { $ne: null }, { $regex: '.*' }, { $exists: true }]

  it.each(operators)('does not let the waitlist email %j match an existing address', async (email) => {
    await WaitlistUser.create(waitlistInput())
    const response = await post('/api/waitlist/add', { ...waitlistInput(), name: 'Eve', email })
    expect(response.status).toBe(400)
    expect(json(response)).toEqual({ error: 'All fields must be text' })
    expect(await WaitlistUser.countDocuments()).toBe(1)
  })

  it.each(['name', 'gender', 'city'])('rejects a waitlist %s that is not text', async (field) => {
    const response = await post('/api/waitlist/add', { ...waitlistInput(), [field]: ['Asha'] })
    expect(response.status).toBe(400)
    expect(json(response)).toEqual({ error: 'All fields must be text' })
    expect(await WaitlistUser.countDocuments()).toBe(0)
  })

  it('rejects an array email, and does not read an operator sent as a urlencoded form', async () => {
    await WaitlistUser.create(waitlistInput())
    expect((await post('/api/waitlist/add', { ...waitlistInput(), email: ['asha@example.test'] })).status).toBe(400)
    const form = await request('/api/waitlist/add', {
      method: 'POST', raw: 'name=Eve&email[$ne]=x&gender=Female&city=Delhi',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    })
    expect(form.status).toBe(400)
    expect(json(form)).toEqual({ error: 'All fields are required' })
    expect(await WaitlistUser.countDocuments()).toBe(1)
  })

  it('rejects a malformed waitlist email', async () => {
    const response = await post('/api/waitlist/add', { ...waitlistInput(), email: 'not-an-email' })
    expect(response.status).toBe(400)
    expect(json(response)).toEqual({ error: 'Please provide a valid email address' })
    expect(await WaitlistUser.countDocuments()).toBe(0)
  })

  it.each([...operators, 'admin123', ['507f1f77bcf86cd799439011']])('rejects the approver id %j and leaves the product pending', async (adminId) => {
    const seller = await Brand.create(brandInput())
    const product = await Product.create(productInput({ sellerId: seller.id }))
    const response = await legacyRequest(`/api/admin/products/${product.id}/approve`, { method: 'PUT', body: { adminId } })
    expect(response.status).toBe(400)
    expect(json(response)).toEqual({ message: 'Invalid admin id' })
    expect(await Product.findById(product.id).lean()).toMatchObject({ status: 'pending' })
  })

  it.each([
    ['PUT', '/api/admin/products/not-an-id/approve', 'Invalid product id'],
    ['PUT', '/api/admin/products/not-an-id/reject', 'Invalid product id'],
    ['GET', '/api/admin/products/not-an-id', 'Invalid seller id'],
    ['GET', '/api/admin/products/aaaaaaaaaaaa', 'Invalid seller id'],
  ])('answers %s %s with 400 instead of a cast failure', async (method, path, message) => {
    const response = await legacyRequest(path, { method, body: method === 'PUT' ? {} : undefined })
    expect(response.status).toBe(400)
    expect(json(response)).toEqual({ message })
  })

  it('matches operator objects literally in any query, as defence in depth behind the checks above', async () => {
    await WaitlistUser.create(waitlistInput())
    // Without Mongoose's sanitizeFilter this returns every user; with it the operator is wrapped in
    // $eq and fails to cast to a string.
    await expect(WaitlistUser.find({ email: { $gt: '' } })).rejects.toThrow(/Cast to string failed/)
    // Population still works, because Mongoose marks the $in filters it builds itself as trusted.
    const seller = await Brand.create(brandInput())
    await Product.create(productInput({ sellerId: seller.id }))
    const response = await legacyRequest('/api/admin/products')
    expect(json(response).products[0].sellerId.email).toBe('kiran@example.test')
  })

  // Mongoose before 8.24.7 left these shapes unsanitized (GHSA-wpg9-53fq-2r8h, GHSA-pcrw-h46h-c93h).
  it('sanitizes operators inside $nor and in countDocuments too', async () => {
    await WaitlistUser.create(waitlistInput())
    await expect(WaitlistUser.find({ $nor: [{ email: { $exists: false } }] })).rejects.toThrow(/Cast to string failed/)
    await expect(WaitlistUser.countDocuments({ email: { $gt: '' } })).rejects.toThrow(/Cast to string failed/)
  })

  it('treats a differently cased or padded address as the same waitlist entry', async () => {
    expect((await post('/api/waitlist/add', waitlistInput())).status).toBe(201)
    const response = await post('/api/waitlist/add', { ...waitlistInput(), email: '  ASHA@Example.test ' })
    expect(response.status).toBe(201)
    expect(json(response)).toEqual(ON_THE_WAITLIST)
    expect(await WaitlistUser.countDocuments()).toBe(1)
  })
})

describe('rate limiting (CodeQL js/missing-rate-limiting)', () => {
  const limited = () => createApp({ env: LEGACY, rateLimits: budgets(2) })
  const expectLimited = (response, limit = 2) => {
    expect(response.status).toBe(429)
    expect(json(response)).toEqual({ message: 'Too many requests, please try again later.' })
    expect(response.headers.get('ratelimit-policy')).toMatch(new RegExp(`q=${limit};`))
  }

  it('stops the third waitlist submission before it is stored', async () => {
    await withServer(limited(), async (base) => {
      expect((await post('/api/waitlist/add', waitlistInput(), { base })).status).toBe(201)
      expect((await post('/api/waitlist/add', { ...waitlistInput(), email: 'b@example.test' }, { base })).status).toBe(201)
      expectLimited(await post('/api/waitlist/add', { ...waitlistInput(), email: 'c@example.test' }, { base }))
      expect(await WaitlistUser.countDocuments()).toBe(2)
    })
  })

  it('stops the third brand registration', async () => {
    await withServer(limited(), async (base) => {
      for (let i = 0; i < 2; i += 1) {
        expect((await post('/api/register-brand', { ...brandInput(), email: `brand${i}@example.test` }, { base })).status).toBe(201)
      }
      expectLimited(await post('/api/register-brand', { ...brandInput(), email: 'brand2@example.test' }, { base }))
      expect(await Brand.countDocuments()).toBe(2)
    })
  })

  it('shares one budget across catalog and image uploads', async () => {
    const upload = vi.spyOn(cloudinary.uploader, 'upload_stream')
    const seller = await Brand.create(brandInput())
    await withServer(limited(), async (base) => {
      for (let i = 0; i < 2; i += 1) {
        expect((await post('/api/upload/products', { sellerId: seller.id, products: [productInput()] }, { base })).status).toBe(200)
      }
      expectLimited(await post('/api/upload/products', { sellerId: seller.id, products: [productInput()] }, { base }))
      const images = await fetch(`${base}/api/upload/images`, { method: 'POST', body: imageForm([['image', 'image.png']]) })
      expect(images.status).toBe(429)
      expect(upload).not.toHaveBeenCalled()
      expect(await Product.countDocuments()).toBe(2)
    })
  })

  it('shares one budget across the admin endpoints, so a third call cannot approve', async () => {
    const seller = await Brand.create(brandInput())
    const product = await Product.create(productInput({ sellerId: seller.id }))
    await withServer(limited(), async (base) => {
      expect((await request('/api/admin/sellers', { base })).status).toBe(200)
      expect((await request(`/api/admin/products/${seller.id}`, { base })).status).toBe(200)
      expectLimited(await request(`/api/admin/products/${product.id}/approve`, { method: 'PUT', body: {}, base }))
      expectLimited(await request(`/api/admin/products/${product.id}/reject`, { method: 'PUT', base }))
      expectLimited(await request('/api/admin/products', { base }))
      expect((await Product.findById(product.id).lean()).status).toBe('pending')
    })
  })

  it('keys budgets on the client address the trusted proxy reports', async () => {
    await withServer(createApp({ env: LEGACY, rateLimits: budgets(1), trustProxy: 1 }), async (base) => {
      const from = forwardedFrom(base)
      expect((await from('203.0.113.1')).status).toBe(200)
      expect((await from('203.0.113.1')).status).toBe(429)
      expect((await from('203.0.113.2')).status).toBe(200)
    })
  })

  it('ignores X-Forwarded-For when no proxy is trusted, so a client cannot pick a fresh budget', async () => {
    // express-rate-limit reports the unexpected header once through console.error.
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await withServer(createApp({ env: LEGACY, rateLimits: budgets(1), trustProxy: false }), async (base) => {
      const from = forwardedFrom(base)
      expect((await from('203.0.113.1')).status).toBe(200)
      expect((await from('203.0.113.2')).status).toBe(429)
    })
  })

  it('reads TRUST_PROXY from the environment it is given', async () => {
    await withServer(createApp({ rateLimits: budgets(1), env: { ...LEGACY, TRUST_PROXY: '1' } }), async (base) => {
      const from = forwardedFrom(base)
      expect((await from('203.0.113.1')).status).toBe(200)
      expect((await from('203.0.113.2')).status).toBe(200)
    })
  })

  it('gives one budget to an IPv6 /56, so a client cannot rotate through its own addresses', async () => {
    await withServer(createApp({ env: LEGACY, rateLimits: budgets(1), trustProxy: 1 }), async (base) => {
      const from = forwardedFrom(base)
      expect((await from('2001:db8:0:1::1')).status).toBe(200)
      expect((await from('2001:db8:0:1:ffff::2')).status).toBe(429)
      expect((await from('2001:db8:0:ff00::1')).status).toBe(200)
    })
  })

  it('refuses an over-budget catalog upload before reading its body', async () => {
    const seller = await Brand.create(brandInput())
    await withServer(createApp({ env: LEGACY, rateLimits: budgets(1) }), async (base) => {
      expect((await post('/api/upload/products', { sellerId: seller.id, products: [productInput()] }, { base })).status).toBe(200)
      // A parser running first would answer this malformed body with 400; the limiter answers first.
      const response = await request('/api/upload/products', { method: 'POST', raw: `{${'x'.repeat(1024 * 1024)}`, base })
      expect(response.status).toBe(429)
    })
  })

  it('does not limit the health check, which touches no database', async () => {
    await withServer(limited(), async (base) => {
      for (let i = 0; i < 5; i += 1) expect((await request('/api/health', { base })).status).toBe(200)
    })
  })

  it('gives the legacy admin and upload routes their default budgets when they are mounted', async () => {
    await withServer(createApp({ env: LEGACY }), async (base) => {
      const admin = await request('/api/admin/sellers', { base })
      expect(admin.status).toBe(200)
      expect(admin.headers.get('ratelimit-policy')).toMatch(/q=300;\s*w=900/)
      const upload = await post('/api/upload/products', {}, { base })
      expect(upload.status).toBe(400)
      expect(upload.headers.get('ratelimit-policy')).toMatch(/q=30;\s*w=900/)
    })
  })
})

describe('responses do not leak internals', () => {
  it('does not announce the framework', async () => {
    const response = await request('/api/health')
    expect(response.headers.get('x-powered-by')).toBeNull()
  })

  it.each([
    ['GET', '/api/health', undefined, 200],
    ['GET', '/api/does-not-exist', undefined, 404],
    ['POST', '/api/waitlist/add', '{}', 400],
    ['POST', '/api/waitlist/add', '{bad json', 400],
  ])('sends the security headers on %s %s (%s) without breaking CORS', async (method, path, raw, status) => {
    const response = await request(path, { method, raw, headers: { Origin: 'https://shazlo.store' } })
    expect(response.status).toBe(status)
    expect(response.headers.get('x-content-type-options')).toBe('nosniff')
    expect(response.headers.get('x-frame-options')).toBe('SAMEORIGIN')
    expect(response.headers.get('content-security-policy')).toMatch(/default-src 'self'/)
    expect(response.headers.get('referrer-policy')).toBe('no-referrer')
    expect(response.headers.get('access-control-allow-origin')).toBe('*')
  })

  // The app takes helmet's defaults, so a helmet upgrade can change what is sent without any change
  // here. The whole set is listed: a header that changes, goes or appears is a decision to make.
  it('sends exactly these security headers', async () => {
    const response = await request('/api/health')
    const sent = Object.fromEntries([...response.headers].filter(([name]) =>
      !['access-control-allow-origin', 'connection', 'content-length', 'content-type', 'date', 'etag', 'keep-alive'].includes(name)))
    expect(sent).toEqual({
      'content-security-policy': "default-src 'self';base-uri 'self';font-src 'self' https: data:;form-action 'self';"
        + "frame-ancestors 'self';img-src 'self' data:;object-src 'none';script-src 'self';script-src-attr 'none';"
        + "style-src 'self' https: 'unsafe-inline';upgrade-insecure-requests",
      'cross-origin-opener-policy': 'same-origin',
      'cross-origin-resource-policy': 'same-origin',
      'origin-agent-cluster': '?1',
      'referrer-policy': 'no-referrer',
      'strict-transport-security': 'max-age=31536000; includeSubDomains',
      'x-content-type-options': 'nosniff',
      'x-dns-prefetch-control': 'off',
      'x-download-options': 'noopen',
      'x-frame-options': 'SAMEORIGIN',
      'x-permitted-cross-domain-policies': 'none',
      'x-xss-protection': '0',
    })
  })

  it('still answers a cross-origin preflight from an allowed origin', async () => {
    await withServer(createApp({ env: { CORS_ORIGIN: 'https://shazlo.store' } }), async (base) => {
      const response = await fetch(`${base}/api/waitlist/add`, {
        method: 'OPTIONS',
        headers: { Origin: 'https://shazlo.store', 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type' },
      })
      expect(response.status).toBe(204)
      expect(response.headers.get('access-control-allow-origin')).toBe('https://shazlo.store')
      expect(response.headers.get('x-content-type-options')).toBe('nosniff')
    })
  })

  it.each([
    ['GET', '/api/admin/sellers', Brand, 'find', 'Failed to fetch sellers'],
    ['GET', '/api/admin/products', Product, 'find', 'Failed to fetch products'],
    ['GET', '/api/admin/products/507f1f77bcf86cd799439011', Product, 'find', 'Failed to fetch products'],
    ['PUT', '/api/admin/products/507f1f77bcf86cd799439011/approve', Product, 'findByIdAndUpdate', 'Failed to approve product'],
    ['PUT', '/api/admin/products/507f1f77bcf86cd799439011/reject', Product, 'findByIdAndUpdate', 'Failed to reject product'],
  ])('answers a failed %s %s with a fixed message', async (method, path, model, operation, message) => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(model, operation).mockImplementation(() => { throw new Error('private connection details') })
    const response = await legacyRequest(path, { method, body: method === 'PUT' ? {} : undefined })
    expect(response.status).toBe(500)
    expect(json(response)).toEqual({ message })
  })

  it.each([
    ['a price that is not a number', { price: 'free' }],
    ['a name sent as an object', { name: { $gt: '' } }],
  ])('answers a catalog row with %s with 400 and without the validation details', async (_label, change) => {
    const seller = await Brand.create(brandInput())
    const response = await legacyPost('/api/upload/products', { sellerId: seller.id, products: [productInput(change)] })
    expect(response.status).toBe(400)
    expect(json(response)).toEqual({ message: 'Invalid product data' })
    expect(await Product.countDocuments()).toBe(0)
  })

  it('still answers a database failure during a catalog save with a fixed 500', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(Product, 'insertMany').mockRejectedValue(new Error('private connection details'))
    const seller = await Brand.create(brandInput())
    const response = await legacyPost('/api/upload/products', { sellerId: seller.id, products: [productInput()] })
    expect(response.status).toBe(500)
    expect(json(response)).toEqual({ message: 'Failed to save products' })
  })

  it('answers a provider failure without the provider message', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    cloudinaryAnswers({ error: new Error('api_secret mismatch for key 1234') })
    const response = await fetch(`${legacyUrl}/api/upload/images`, { method: 'POST', body: imageForm([[png(), 'image.png']]) })
    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({ message: 'Upload failed' })
  })
})

describe('odd bodies on the public forms', () => {
  it.each(['[]', '["Asha"]', '"Asha"', '42', 'null', 'true', '{"name":{"__proto__":{"length":1}}}'])(
    'answers the JSON body %s with 400 and stores nothing', async (raw) => {
      const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
      for (const path of ['/api/waitlist/add', '/api/register-brand']) {
        const response = await request(path, { method: 'POST', raw })
        expect(response.status).toBe(400)
        expect(response.headers.get('content-type')).toMatch(/application\/json/)
      }
      expect(logged).not.toHaveBeenCalled()
      expect(await WaitlistUser.countDocuments()).toBe(0)
      expect(await Brand.countDocuments()).toBe(0)
    })

  it('answers a JSON body in a charset it does not read with 415', async () => {
    const response = await request('/api/waitlist/add', {
      method: 'POST', raw: JSON.stringify(waitlistInput()), headers: { 'Content-Type': 'application/json; charset=latin1' },
    })
    expect(response.status).toBe(415)
    expect(await WaitlistUser.countDocuments()).toBe(0)
  })

  it('stores only the two prices of a price range', async () => {
    const response = await post('/api/register-brand', { ...brandInput(), price_range: { min: 1, max: 2, note: 'x'.repeat(50_000), $set: { status: 'approved' } } })
    expect(response.status).toBe(201)
    const saved = await Brand.findOne().lean()
    expect(saved.price_range).toEqual({ min: 1, max: 2 })
    expect(saved.status).toBe('pending')
  })

  it('keeps one brand when the same address arrives at once written differently', async () => {
    const statuses = await Promise.all(['kiran@example.test', ' KIRAN@example.test', 'Kiran@Example.Test '].map((email) =>
      post('/api/register-brand', { ...brandInput(), email }).then((response) => response.status)))
    expect(statuses.sort()).toEqual([201, 409, 409])
    expect(await Brand.countDocuments()).toBe(1)
  })

  it('keeps one waitlist entry when the same address arrives at once written differently', async () => {
    const statuses = await Promise.all(['asha@example.test', ' ASHA@example.test', 'Asha@Example.Test '].map((email) =>
      post('/api/waitlist/add', { ...waitlistInput(), email }).then((response) => response.status)))
    expect(statuses).toEqual([201, 201, 201])
    expect(await WaitlistUser.countDocuments()).toBe(1)
  })

  it('registers different brands at once without queueing them behind each other', async () => {
    const statuses = await Promise.all(Array.from({ length: 5 }, (_, i) =>
      post('/api/register-brand', { ...brandInput(), email: `brand${i}@example.test` }).then((response) => response.status)))
    expect(statuses).toEqual([201, 201, 201, 201, 201])
    expect(await Brand.countDocuments()).toBe(5)
  })
})

describe('attempts to get around the limits', () => {
  it('lets exactly the budget through when requests arrive at once', async () => {
    await withServer(createApp({ rateLimits: budgets(2) }), async (base) => {
      const statuses = await Promise.all(Array.from({ length: 10 }, (_, i) =>
        post('/api/waitlist/add', { ...waitlistInput(), email: `burst${i}@example.test` }, { base }).then((response) => response.status)))
      expect(statuses.filter((status) => status === 201)).toHaveLength(2)
      expect(statuses.filter((status) => status === 429)).toHaveLength(8)
    })
    expect(await WaitlistUser.countDocuments()).toBe(2)
  })

  it('does not give a fresh budget to a client that prepends addresses to X-Forwarded-For', async () => {
    await withServer(createApp({ env: LEGACY, rateLimits: budgets(1), trustProxy: 1 }), async (base) => {
      const from = forwardedFrom(base)
      expect((await from('198.51.100.7')).status).toBe(200)
      expect((await from('203.0.113.9, 198.51.100.7')).status).toBe(429)
      expect((await from('::ffff:198.51.100.7')).status).toBe(429)
    })
  })

  it.each(['/api/upload/products', '/API/UPLOAD/PRODUCTS', '/api/upload/products/'])(
    'parses a catalog larger than the form limit at %s, as Express routes it', async (path) => {
      const seller = await Brand.create(brandInput())
      const products = Array.from({ length: 200 }, (_, i) => productInput({ productId: `KS-${i}`, description: 'd'.repeat(1000) }))
      const response = await legacyPost(path, { sellerId: seller.id, products })
      expect(response.status).toBe(200)
      expect(await Product.countDocuments()).toBe(200)
    })

  it.each(['/api/waitlist/add', '/api/upload/products'])('cuts off a gzip bomb at %s once it inflates past the limit', async (path) => {
    const bomb = gzipSync(Buffer.from(JSON.stringify({ name: 'a'.repeat(20 * 1024 * 1024) })))
    expect(bomb.length).toBeLessThan(100 * 1024)
    const response = await legacyRequest(path, { method: 'POST', raw: bomb, headers: { 'Content-Encoding': 'gzip' } })
    expect(response.status).toBe(413)
    expect(json(response)).toEqual({ message: 'request entity too large' })
  })
})

describe('unauthenticated legacy routes are off by default (#264)', () => {
  it.each([
    ['GET', '/api/admin/sellers'],
    ['GET', '/api/admin/products'],
    ['GET', '/api/admin/products/507f1f77bcf86cd799439011'],
    ['PUT', '/api/admin/products/507f1f77bcf86cd799439011/approve'],
    ['PUT', '/api/admin/products/507f1f77bcf86cd799439011/reject'],
    ['POST', '/api/upload/products'],
    ['POST', '/api/upload/images'],
  ])('%s %s answers 404 and never touches data or Cloudinary', async (method, path) => {
    const seller = await Brand.create(brandInput())
    await Product.create(productInput({ sellerId: seller.id }))
    const upload = vi.spyOn(cloudinary.uploader, 'upload_stream')
    const response = await request(path, { method, body: method === 'GET' ? undefined : {} })
    expect(response.status).toBe(404)
    expect(json(response)).toEqual({ message: 'Route not found' })
    expect(response.text).not.toContain('kiran@example.test')
    expect(upload).not.toHaveBeenCalled()
    expect((await Product.findOne().lean()).status).not.toBe('approved')
    expect(await Product.countDocuments()).toBe(1)
  })

  it.each([undefined, '', 'false', '1', 'yes'])('stays off when LEGACY_ADMIN_ENABLED is %j', (value) => {
    expect(legacyAdminEnabled({ LEGACY_ADMIN_ENABLED: value })).toBe(false)
  })

  it.each(['true', ' TRUE '])('turns on only for an explicit true (%j)', (value) => {
    expect(legacyAdminEnabled({ LEGACY_ADMIN_ENABLED: value })).toBe(true)
  })

  // Unset, CORS_ORIGIN lets every origin read every answer, and the admin routes have no
  // authentication: any site the developer visits could list sellers and approve products.
  it.each([{}, { CORS_ORIGIN: '' }, { CORS_ORIGIN: ' , ' }])('refuses to mount them without a CORS allow-list (%j)', (cors) => {
    expect(() => createApp({ env: { LEGACY_ADMIN_ENABLED: 'true', ...cors } })).toThrow(/LEGACY_ADMIN_ENABLED=true needs CORS_ORIGIN/)
  })

  it('mounts them with a CORS allow-list, and answers only the listed origins', async () => {
    await withServer(createApp({ env: { LEGACY_ADMIN_ENABLED: 'true', CORS_ORIGIN: 'http://localhost:5173' } }), async (base) => {
      const listed = await request('/api/admin/sellers', { base, headers: { Origin: 'http://localhost:5173' } })
      expect(listed.status).toBe(200)
      expect(listed.headers.get('access-control-allow-origin')).toBe('http://localhost:5173')
      const other = await request('/api/admin/sellers', { base, headers: { Origin: 'https://evil.example' } })
      expect(other.headers.get('access-control-allow-origin')).toBeNull()
    })
  })

  it.each([
    [{ RENDER: 'true' }],
    [{ RENDER: 'true', NODE_ENV: 'development' }],
    [{ NODE_ENV: 'production' }],
    [{ NODE_ENV: ' Production ' }],
  ])('refuses to mount them on a deployed service (%j)', (env) => {
    expect(() => createApp({ env: { ...LEGACY, ...env } })).toThrow(/LEGACY_ADMIN_ENABLED=true is for local development/)
    expect(() => createApp({ env: { ...env, CORS_ORIGIN: 'https://shazlo.store' } })).not.toThrow()
  })

  it.each([
    'https://shazlo.store', 'http://192.168.1.20:5173', 'http://localhost.evil.example', 'http://127.0.0.1.evil.example',
    'http://evillocalhost', 'http://[2001:db8::1]:5173', 'http://0.0.0.0:5173',
  ])('refuses to mount them for the origin %s, which is not on this machine', (origin) => {
    expect(() => createApp({ env: { LEGACY_ADMIN_ENABLED: 'true', CORS_ORIGIN: `http://localhost:5173,${origin}` } }))
      .toThrow(`CORS_ORIGIN contains "${origin}"`)
  })

  it.each(['http://localhost:5173', 'https://crm.LOCALHOST', 'http://127.0.0.1:5173', 'http://127.8.9.10', 'http://[::1]:5173'])('mounts them for %s', (origin) => {
    expect(() => createApp({ env: { LEGACY_ADMIN_ENABLED: 'true', CORS_ORIGIN: origin } })).not.toThrow()
  })

  it('still allows every origin on the public routes alone while CORS_ORIGIN is unset', () => {
    expect(() => createApp({ env: { LEGACY_ADMIN_ENABLED: 'false' } })).not.toThrow()
  })

  it('stays off in a .env copied from .env.example, as the README setup says to do', () => {
    const example = dotenv.parse(readFileSync(fileURLToPath(new URL('../.env.example', import.meta.url))))
    expect(Object.keys(example)).toContain('LEGACY_ADMIN_ENABLED')
    expect(legacyAdminEnabled(example)).toBe(false)
  })
})

// A multipart upload or a bodiless PUT is sent cross-origin without a CORS preflight, so the
// allow-list alone only hides the answer: the request still runs. The legacy routes therefore
// refuse a browser request from an origin that is not listed.
describe('legacy admin and upload routes refuse requests from other sites', () => {
  const evil = { Origin: 'https://evil.example' }

  it.each(['https://evil.example', 'null', 'http://localhost:5174'])('refuses an image upload from %s before Cloudinary', async (origin) => {
    const upload = vi.spyOn(cloudinary.uploader, 'upload_stream')
    const response = await fetch(`${legacyUrl}/api/upload/images`, {
      method: 'POST', headers: { Origin: origin }, body: imageForm([[png('photo'), 'photo.png']]),
    })
    expect(response.status).toBe(403)
    expect(await response.json()).toEqual({ message: 'This origin may not use the legacy admin routes' })
    expect(upload).not.toHaveBeenCalled()
  })

  it('refuses a catalog upload, an approval and a list from another site', async () => {
    const seller = await Brand.create(brandInput())
    const product = await Product.create(productInput({ sellerId: seller.id }))
    const upload = await legacyRequest('/api/upload/products', { method: 'POST', body: { sellerId: seller.id, products: [productInput()] }, headers: evil })
    const approve = await legacyRequest(`/api/admin/products/${product.id}/approve`, { method: 'PUT', headers: evil })
    const list = await legacyRequest('/api/admin/sellers', { headers: evil })
    expect([upload.status, approve.status, list.status]).toEqual([403, 403, 403])
    expect(list.text).not.toContain('kiran@example.test')
    expect(await Product.countDocuments()).toBe(1)
    expect((await Product.findById(product.id).lean()).status).toBe('pending')
  })

  it('serves the listed origin, and a request with no Origin (curl, a server)', async () => {
    cloudinaryAnswers({ url: 'https://images.example.test/photo' })
    const listed = await fetch(`${legacyUrl}/api/upload/images`, {
      method: 'POST', headers: { Origin: 'http://localhost:5173' }, body: imageForm([[png('photo'), 'photo.png']]),
    })
    expect(listed.status).toBe(200)
    expect(listed.headers.get('access-control-allow-origin')).toBe('http://localhost:5173')
    const seller = await Brand.create(brandInput())
    const product = await Product.create(productInput({ sellerId: seller.id }))
    expect((await legacyRequest(`/api/admin/products/${product.id}/approve`, { method: 'PUT', headers: { Origin: 'http://localhost:5173' } })).status).toBe(200)
    expect((await legacyRequest('/api/admin/sellers')).status).toBe(200)
  })

  // fetch cannot set Host. No Origin is sent, as on a page's request to its own origin.
  const withHost = async (port, headers, path = '/api/admin/sellers', method = 'GET') => {
    const outgoing = http.request({ host: '127.0.0.1', port, path, method, headers, setHost: false })
    outgoing.end()
    const [response] = await once(outgoing, 'response')
    response.setEncoding('utf8')
    let text = ''
    for await (const chunk of response) text += chunk
    return { status: response.statusCode, text }
  }

  it.each(['evil.example', 'evil.example:5000', 'localhost.evil.example', '127.0.0.1.evil.example', '192.168.1.20:5000', 'localhost:80@evil.example', '[2001:db8::1]:5000', ''])(
    'refuses a request that names another host: %j', async (host) => {
      await Brand.create(brandInput())
      const { port } = legacyServer.address()
      const list = await withHost(port, { Host: host })
      expect(list.status).toBe(403)
      expect(JSON.parse(list.text)).toEqual({ message: 'The legacy admin routes answer this machine only' })
      expect((await withHost(port, { Host: host }, '/API/Upload/images', 'POST')).status).toBe(403)
    })

  it.each(['localhost:5000', 'LOCALHOST', 'api.localhost:5000', '127.0.0.1:5000', '[::1]:5000'])('serves a request to this machine by the name %s', async (host) => {
    expect((await withHost(legacyServer.address().port, { Host: host })).status).toBe(200)
  })

  it('reads the real Host and peer, not what forwarding headers say, with a trusted proxy', async () => {
    await withServer(createApp({ env: { ...LEGACY, TRUST_PROXY: '1' } }), async (base) => {
      const port = new URL(base).port
      const forwarded = { 'X-Forwarded-Host': 'localhost', 'X-Forwarded-For': '127.0.0.1' }
      expect((await withHost(port, { Host: 'evil.example', ...forwarded })).status).toBe(403)
      expect((await withHost(port, { Host: 'localhost' })).status).toBe(200)
    })
  })

  it.each([['192.168.1.20', 403], ['::ffff:192.168.1.20', 403], ['fe80::1', 403], ['::1', 200], ['::ffff:127.0.0.1', 200]])(
    'answers a peer at %s with %i', async (address, status) => {
      const instance = http.createServer(legacyApp)
      instance.on('connection', (socket) => Object.defineProperty(socket, 'remoteAddress', { value: address }))
      await withServer(instance, async (base) => {
        expect((await withHost(new URL(base).port, { Host: 'localhost', 'X-Forwarded-For': '127.0.0.1' })).status).toBe(status)
        // The public routes are open to every address.
        expect((await request('/api/health', { base })).status).toBe(200)
      })
    })

  // The legacy app picks the admin portal and the seller screens by subdomain (app/src/App.jsx).
  it.each(['http://crm.localhost:5173', 'http://seller.localhost:5173'])(
    'serves the screens at %s with a .env copied from .env.example and LEGACY_ADMIN_ENABLED=true', async (origin) => {
      const example = dotenv.parse(readFileSync(fileURLToPath(new URL('../.env.example', import.meta.url))))
      await withServer(createApp({ env: { ...example, LEGACY_ADMIN_ENABLED: 'true' } }), async (base) => {
        const response = await request('/api/admin/sellers', { base, headers: { Origin: origin } })
        expect(response.status).toBe(200)
        expect(response.headers.get('access-control-allow-origin')).toBe(origin)
      })
    })

  it('leaves the public forms to CORS: another site\'s JSON needs a preflight, which it does not pass', async () => {
    const response = await post('/api/waitlist/add', waitlistInput(), { base: legacyUrl, headers: evil })
    expect(response.status).toBe(201)
    expect(response.headers.get('access-control-allow-origin')).toBeNull()
  })
})

describe('CORS allow-list (#264)', () => {
  const origin = async (env, requestOrigin) => {
    const instance = createApp({ env }).listen(0, '127.0.0.1')
    await once(instance, 'listening')
    try {
      const response = await fetch(`http://127.0.0.1:${instance.address().port}/api/health`, { headers: { Origin: requestOrigin } })
      return response.headers.get('access-control-allow-origin')
    } finally {
      await new Promise((resolve) => instance.close(resolve))
    }
  }

  it('allows only the configured origins, ignoring spaces and trailing slashes', async () => {
    const env = { CORS_ORIGIN: 'https://shazlo.store/, https://www.shazlo.store' }
    expect(await origin(env, 'https://shazlo.store')).toBe('https://shazlo.store')
    expect(await origin(env, 'https://www.shazlo.store')).toBe('https://www.shazlo.store')
    expect(await origin(env, 'https://evil.example')).toBeNull()
  })

  it('parses the list and treats an empty value as unset', () => {
    expect(corsOrigins({ CORS_ORIGIN: 'https://a.test, https://b.test/' })).toEqual(['https://a.test', 'https://b.test'])
    // undefined, not null: CodeQL reads a null origin as permissive (js/cors-permissive-configuration).
    expect(corsOrigins({ CORS_ORIGIN: ' ' })).toBeUndefined()
    expect(corsOrigins({ CORS_ORIGIN: ',' })).toBeUndefined()
    expect(corsOrigins({})).toBeUndefined()
  })

  it('matches an entry typed with capital letters against the browser\'s lower-case origin (#289)', async () => {
    const env = { CORS_ORIGIN: 'https://Shazlo.store' }
    expect(corsOrigins(env)).toEqual(['https://shazlo.store'])
    expect(await origin(env, 'https://shazlo.store')).toBe('https://shazlo.store')
  })

  it('refuses CORS_ORIGIN=* with a clear message instead of blocking every origin (#289)', () => {
    expect(() => corsOrigins({ CORS_ORIGIN: '*' })).toThrow(/CORS_ORIGIN.*\*/)
    expect(() => corsOrigins({ CORS_ORIGIN: 'https://a.test, *' })).toThrow(/CORS_ORIGIN/)
    expect(() => createApp({ env: { CORS_ORIGIN: ' * ' } })).toThrow(/CORS_ORIGIN/)
  })

  it('refuses CORS_ORIGIN=null: it would let sandboxed frames and file:// pages read every answer', async () => {
    expect(() => corsOrigins({ CORS_ORIGIN: 'null' })).toThrow(/CORS_ORIGIN.*"null"/)
    expect(() => corsOrigins({ CORS_ORIGIN: 'https://a.test, NULL' })).toThrow(/CORS_ORIGIN/)
    expect(() => createApp({ env: { CORS_ORIGIN: 'null' } })).toThrow(/CORS_ORIGIN/)
  })

  it.each([
    ['shazlo.store', 'no scheme'],
    ['https://shazlo.store/waitlist', 'a path'],
    ['https://shazlo.store?x=1', 'a query'],
    ['https://shazlo.store#top', 'a fragment'],
    ['https://*.shazlo.store', 'a wildcard'],
    ['ftp://shazlo.store', 'not http or https'],
  ])('refuses an entry that no browser origin can ever match, and names it: %s (%s)', (entry) => {
    const error = (() => {
      try {
        corsOrigins({ CORS_ORIGIN: `https://ok.test, ${entry}` })
      } catch (e) {
        return e
      }
    })()
    expect(error).toBeInstanceOf(Error)
    expect(error.message).toContain('CORS_ORIGIN')
    expect(error.message).toContain(`"${entry.toLowerCase()}"`)
  })

  it('refuses an entry with a user name or password without repeating it', () => {
    expect(() => corsOrigins({ CORS_ORIGIN: 'https://admin:hunter2@shazlo.store' })).toThrow(/CORS_ORIGIN/)
    expect(() => corsOrigins({ CORS_ORIGIN: 'https://admin:hunter2@shazlo.store' })).not.toThrow(/hunter2/)
  })

  it('writes each entry the way a browser sends the origin: default port dropped, punycode host', async () => {
    expect(corsOrigins({ CORS_ORIGIN: 'https://shazlo.store:443, http://localhost:80, http://localhost:5173, https://Bücher.example' })).toEqual([
      'https://shazlo.store',
      'http://localhost',
      'http://localhost:5173',
      'https://xn--bcher-kva.example',
    ])
    expect(await origin({ CORS_ORIGIN: 'https://shazlo.store:443' }, 'https://shazlo.store')).toBe('https://shazlo.store')
  })

  it('tells a set-but-empty value from an unset one (#289)', () => {
    expect(corsOriginsEmpty({ CORS_ORIGIN: ',' })).toBe(true)
    expect(corsOriginsEmpty({ CORS_ORIGIN: ' , ' })).toBe(true)
    expect(corsOriginsEmpty({ CORS_ORIGIN: '' })).toBe(false)
    expect(corsOriginsEmpty({})).toBe(false)
    expect(corsOriginsEmpty({ CORS_ORIGIN: 'https://a.test' })).toBe(false)
  })

  it.each([{}, { CORS_ORIGIN: '' }, { CORS_ORIGIN: ' , ' }])('allows every origin while CORS_ORIGIN is unset (%j)', async (env) => {
    expect(await origin(env, 'https://anything.example')).toBe('*')
  })
})
