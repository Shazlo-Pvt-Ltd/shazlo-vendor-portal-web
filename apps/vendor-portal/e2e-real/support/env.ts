/**
 * Where the stack lives. The defaults are docker-compose.yml's ports and the portal on 5174, the
 * origin vendor-api's CORS list and email links name.
 */
export const E2E = {
  portalUrl: 'http://localhost:5174',
  vendorApiUrl: process.env.E2E_VENDOR_API_URL ?? 'http://localhost:8002',
  vendorAdminApiUrl: process.env.E2E_VENDOR_ADMIN_API_URL ?? 'http://localhost:8004',
  identityUrl: process.env.E2E_IDENTITY_URL ?? 'http://localhost:8001',
  mailpitUrl: process.env.E2E_MAILPIT_URL ?? 'http://localhost:8025',
  /** identity-api's seeded super_admin, who passes every reviewer check. */
  adminEmail: process.env.E2E_ADMIN_EMAIL ?? 'admin@shazlo.test',
  adminSeedPassword: process.env.E2E_ADMIN_SEED_PASSWORD ?? 'e2e-admin-password-1',
  adminPassword: process.env.E2E_ADMIN_PASSWORD ?? 'e2e-admin-password-2',
  /** `seed-dev --photos`, run for one seller's email, and where from. */
  seedCommand: process.env.E2E_SEED_COMMAND ?? 'docker compose run --rm -T vendor-cli python -m vendor_api.cli seed-dev --photos',
  seedCwd: process.env.E2E_SEED_CWD ?? '../..',
} as const

export const PASSWORD = 'e2e seller passphrase 4821'

/** An address no other run has used, so tests never meet each other's sellers. */
export function uniqueEmail(label: string): string {
  return `${label}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}@e2e.shazlo.test`
}
