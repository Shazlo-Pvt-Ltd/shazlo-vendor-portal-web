import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import AxeBuilder from '@axe-core/playwright'
import { expect, type APIRequestContext, type Page, type TestInfo } from '@playwright/test'
import { E2E, VENDORS } from './env'
import { createAdmin, type TestAdmin } from './identity'
import { bearerOf, moduleFrame, signInFirstTime } from './shell'

interface Named {
  id: string
  name: string
}

/** What `vendor_api.cli seed-dev --work` made (services/seed.py, WorkSeed). */
export interface Work {
  vendor: Named
  pending_vendor: Named
  unset_vendor: Named
  product_review_id: string
  brand_review_id: string
  failed_event_id: string
  product_title: string
}

/**
 * A new batch of undecided work, so no test depends on another's order or leftovers. In CI the command
 * runs in the stack's vendor-cli container; E2E_SEED_COMMAND (split on spaces) and E2E_SEED_CWD point
 * it at a vendor-api run on this machine instead (README.md, "End-to-end tests").
 */
export function seedWork(): Work {
  const [command, ...args] = (process.env.E2E_SEED_COMMAND ?? 'docker compose run --rm -T vendor-cli python -m vendor_api.cli seed-dev --work').split(' ')
  const cwd = process.env.E2E_SEED_CWD ?? fileURLToPath(new URL('../../../..', import.meta.url))
  const out = execFileSync(command!, args, { cwd, encoding: 'utf8' })
  const line = out.split('\n').filter((l) => l.startsWith('{')).pop()
  expect(line, `the seed printed its batch:\n${out}`).toBeTruthy()
  return JSON.parse(line!) as Work
}

export interface Reviewer {
  admin: TestAdmin
  /** vendor-admin-api as this reviewer: the token the module itself last sent. */
  read<T>(path: string): Promise<T>
}

/** A new vendor reviewer, signed in through the shell and past the first password change. */
export async function signInReviewer(page: Page, request: APIRequestContext, label: string): Promise<Reviewer> {
  const admin = await createAdmin(request, label, ['vendor_reviewer'])
  let token: string | null = null
  page.on('request', (r) => {
    if (r.url().startsWith(E2E.vendorAdminApiUrl)) token = bearerOf(r) ?? token
  })
  await signInFirstTime(page, admin)
  return {
    admin,
    async read<T>(path: string): Promise<T> {
      expect(token, 'the module has called vendor-admin-api with a token').not.toBeNull()
      const answer = await request.get(`${E2E.vendorAdminApiUrl}/v1/admin${path}`, { headers: { Authorization: `Bearer ${token}` } })
      expect(answer.ok(), `GET ${path} answered ${answer.status()}: ${await answer.text()}`).toBeTruthy()
      return (await answer.json()) as T
    },
  }
}

/** Opens a module page by its address in the shell, and returns the module's frame. */
export async function openModule(page: Page, path: string) {
  await page.goto(`${VENDORS.basePath}${path}`)
  const frame = moduleFrame(page)
  // Any heading: on a phone an opened event's dialog covers the page's own.
  await expect(frame.getByRole('heading').first()).toBeVisible()
  return frame
}

/** WCAG 2.1 A and AA over the shell and the module's frame; serious and critical violations fail. */
export async function expectAccessible(page: Page, testInfo: TestInfo, name: string): Promise<void> {
  const results = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()
  await testInfo.attach(`axe ${name}`, { body: JSON.stringify(results.violations, null, 2), contentType: 'application/json' })
  const serious = results.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical')
  expect(serious.map((v) => `${v.impact} ${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(' | ')}`), `${name}: accessibility`).toEqual([])
}

/** Ticks every check of the review checklist, which is what unlocks Approve. */
export async function tickChecklist(page: Page): Promise<void> {
  const boxes = moduleFrame(page).getByRole('group', { name: 'Review checklist' }).getByRole('checkbox')
  await expect(boxes.first()).toBeVisible()
  for (const box of await boxes.all()) await box.check()
}
