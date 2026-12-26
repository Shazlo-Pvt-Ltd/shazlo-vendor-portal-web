# vendor-portal

The seller portal (roadmap Phase 5): Shazlo sellers sign in, edit their brand page, list products, import a
catalogue and follow review decisions. Design decisions are in [docs/ui-plan](../../docs/ui-plan/README.md).

## Run it

```bash
npm ci
npm run dev -w @shazlo/vendor-portal
```

It talks to vendor-api at `VITE_VENDOR_API_URL` (required). For a demo without vendor-api, start it with
`VITE_MOCK_API=on VITE_VENDOR_API_URL=http://localhost:8002 npm run dev -w @shazlo/vendor-portal`: a Mock
Service Worker answers vendor-api's routes from memory, seeded with the wireframes'
seller, Kalki Studio: 27 products, two sent back, a brand-page draft, store details complete except payouts
(so products cannot be added, or sent for review, until a payout is saved; saving one asks for the owner's password,
as vendor-api does since #381), commission agreed at 12%, and a size chart
for dresses and kurtas. The seed is described at the top of `src/mocks/db.ts`. Nothing is stored on the
device: a reload starts the demo again and asks to sign in. Demo sign-in, mock data only:

| Email | Password | |
|---|---|---|
| `kiran@kalkistudio.in` | `ajrakh-indigo-26` | owner |
| `meera@kalkistudio.in` | `block-print-staff-26` | staff |
| `ruchi@ruchiprints.in` | `suspended-shop-26` | a suspended brand (shows the blocked page) |

The invite link `/accept-invite?token=invite-kalki-demo` sets a password for the invited staff member.

## How it is built

| Area | Where |
|---|---|
| API contract | vendor-api's `services/vendor-api/openapi.json` |
| Generated types | `npm run api:generate -w @shazlo/vendor-portal` → `src/api/schema.d.ts` (never edit it by hand) |
| Client | `src/api/client.ts` (openapi-fetch, typed with vendor-api's routes; one shared token refresh; error envelope → `ApiError`) |
| Reads and writes | `src/api/queries.ts` (TanStack Query hooks; every cache key and invalidation). Screens see only the view models in `src/api/model.ts`; `src/api/adapters/*` translate to and from vendor-api |
| Option lists and rules | `src/lib/catalog.ts` (product types, size-chart groups, sizes, colours, photo slots, submit check, import parsing), `src/lib/storeDetails.ts` (store-details checks and completeness), `src/lib/validators.ts` (IFSC, GSTIN, UPI, PIN, phone), `src/lib/commission.ts`; labels and messages in `src/copy/catalog.ts`. Screens and the mock API both use them |
| Mock API | `src/mocks`: vendor-api's routes, in memory only (tests, and the demo with `VITE_MOCK_API=on`); `src/mocks/contract.test.ts` checks every answer against the contract |
| Session | `src/session`: the access token in memory only, restored and renewed through vendor-api's HttpOnly refresh cookie (`store.ts`; tabs share sign-in and sign-out over a `BroadcastChannel`, and a sign-out ends them all at once, without waiting for the server). Until vendor-api confirms a sign-out (a 204, or its own `503 service_unavailable`; at most 5 s), one flag in `localStorage`, with no token or address in it (`signOut.ts`), stops every tab and page load from refreshing: they send the sign-out first and stay signed out while it fails, and the sign-in page says so. A new sign-in waits for a sign-out under way, then clears the flag. Requests that set or clear the cookie take turns, across tabs where the browser has Web Locks and within the page otherwise: a renewal waits for a sign-in, a password change or a sign-out under way (not for other tabs' renewals), and is not sent if a newer session started meanwhile. A page load waits at most 2 s, then goes ahead; in a tab with a session a renewal that waited 15 s is put off, not sent. Others wait at most 2 s for a renewal; it then runs on, because its answer may bring the only cookie that still works, until a new session gives it up. A sign-out gives up a password change (12 s is its limit otherwise) or a renewal under way, and a session a change started all the same is ended. Guards `RequireAuth`, `PublicOnly`, `RequireRole` (`guards.tsx`); the blocked-vendor page; unsaved form drafts kept in memory, never in web storage (`drafts.ts`). Ending a session clears the query cache; a refresh that answers after a sign-out (here or in another tab) is thrown away, a `401` renews the session only while a token is held, and a renewal that brings another user, vendor or role clears the cache, drafts and sensitive forms first and does not let the request that got the `401` be sent again; drafts kept after a session ran out go if someone else signs in |
| Shell | `src/shell` (desktop sidebar, phone tab bar, setup banner, notifications) |
| Screens | `src/screens/*` (V-01 to V-09); copy in `src/copy/*` so a translation touches one file per screen |
| Shared components | `packages/ui` (`StatusPill`, `PageHeader`, `StatFigure`, `SectionCard`, `Banner`, `EmptyState`, `Logo`, snackbar) |

## Tests

| Command | What runs |
|---|---|
| `npx vitest run --project vendor-portal` | Unit and integration tests: every screen through the real router, Query client and mock API |
| `npm run e2e -w @shazlo/vendor-portal` | Playwright against the production build: journeys, axe (WCAG 2.1 AA) and screenshots at 1440 px and 390 px |

Screenshot baselines are kept per platform. CI (Linux) writes missing ones and uploads them as an artifact;
commit them under `e2e/__screenshots__/linux/` to turn on comparison.

### Tests against the real services

`e2e-real/` runs the portal against vendor-api, vendor-admin-api, identity-api, Postgres, Redis and Mailpit:
sign-up with the emailed link, the brand page, review decisions, products, bulk import, the session,
accessibility and failure cases, at 1440 px and (the main journeys) 390 px. CI: `e2e-vendor-portal.yml`.

**Cloudinary itself is not covered.** The browser's upload calls are answered by the test with `ready`
assets made by `seed-dev --photos <email>` (`ENV=dev` only). The portal is built with
`NODE_ENV=development`, because a production build refuses an `http://` API.

To start the stack, follow the steps of `.github/workflows/e2e-vendor-portal.yml` from the repository root
(`.env`, keys, migrations, `db-logins`, the admin seed, `docker compose up -d --wait`, with its
`COMPOSE_PROFILES` and `COMPOSE_FILE`), then `npm run e2e:real -w @shazlo/vendor-portal`. The same stack and
`npm run dev -w @shazlo/vendor-portal` are enough to walk the journey by hand; the emails are at
http://localhost:8025.

## Add a screen

1. Add the address to `src/app/paths.ts` and the route, title and access to `src/app/portalRoutes.ts`.
2. Put the screen in `src/screens/<area>/`, its words in `src/copy/<area>.ts`, and its reads and writes in
   `src/api/queries.ts` (screens see `src/api/model.ts`, never the wire types).
3. Give the mock API the route it needs (`src/mocks`), so tests and the demo work.
4. Test it first through the real router (`src/session/renderPortal.tsx`), then add it to the axe list in
   `e2e/screens.spec.ts` and, if it is part of a journey, to `e2e-real/`.
