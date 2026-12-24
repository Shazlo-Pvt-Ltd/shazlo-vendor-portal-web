import { execFileSync } from 'node:child_process'
import type { Page, Route } from '@playwright/test'
import { E2E } from './env'

// Cloudinary is not covered: there is no account, and vendor-api asks Cloudinary itself what was
// uploaded. So the browser's three upload calls (sign, send, register) are answered here, with
// real `ready` assets that `seed-dev --photos` made for this seller. Everything after the upload
// (saving the page or product, review, approval) is the real vendor-api with those ids.

interface Photo {
  id: string
  kind: string
  public_id: string
}

/** A 1×1 PNG, both the file the seller picks and what the image host serves. */
export const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')

export const file = (name: string) => ({ name, mimeType: 'image/png', buffer: PNG })

function seed(email: string): Photo[] {
  const [command, ...args] = E2E.seedCommand.split(' ')
  const out = execFileSync(command!, [...args, email], { cwd: E2E.seedCwd, encoding: 'utf8' })
  return (JSON.parse(out.trim().split('\n').at(-1)!) as { photos: Photo[] }).photos
}

const cors = { 'access-control-allow-origin': E2E.portalUrl, 'access-control-allow-credentials': 'true' }
const json = (route: Route, status: number, body: unknown) => route.fulfill({ status, headers: cors, json: body })

export async function fakeImageHost(page: Page, email: string): Promise<void> {
  const unused = seed(email)
  const signed = new Map<string, Photo>()

  await page.route(`${E2E.vendorApiUrl}/v1/vendor/assets/sign`, (route) => {
    const { kind } = route.request().postDataJSON() as { kind: string }
    const at = unused.findIndex((photo) => photo.kind === kind)
    if (at < 0) return route.abort()
    const [photo] = unused.splice(at, 1) as [Photo]
    signed.set(photo.public_id, photo)
    return json(route, 201, {
      asset_id: photo.id,
      public_id: photo.public_id,
      upload_url: 'https://api.cloudinary.com/v1_1/e2ecloud/image/upload',
      fields: { public_id: photo.public_id },
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      max_bytes: 10 * 1024 * 1024,
      allowed_content_types: ['image/jpeg', 'image/png', 'image/webp'],
    })
  })
  await page.route('https://api.cloudinary.com/**', (route) => route.fulfill({ status: 200, headers: { 'access-control-allow-origin': '*' }, json: {} }))
  await page.route(`${E2E.vendorApiUrl}/v1/vendor/assets`, (route) => {
    const { public_id } = route.request().postDataJSON() as { public_id: string }
    const photo = signed.get(public_id)
    return photo ? json(route, 201, photo) : route.abort()
  })
  await page.route('https://res.cloudinary.com/**', (route) => route.fulfill({ status: 200, contentType: 'image/png', body: PNG }))
}
