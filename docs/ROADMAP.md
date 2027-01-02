# Vendor Portal + Shazlo-One: rewrite roadmap

## Context
Shazlo is being split into microservices that feed a central consumer application. The central app lives in a separate repo and is not built here. This roadmap covers two things:

- **Vendor Portal**: vendors sign up, personalise their brand page and list products. Everything a vendor submits stays *pending* until an admin reviews it.
- **Shazlo-One**: one admin shell that hosts the admin UI of every microservice. The Vendor Portal's admin module lives inside it. Admins review what vendors submit (brand page content, images, products) and approve or reject it. Only approved content is sent to the central app.

The legacy code (`app/` and `backend/`, which is all this repo held when the rewrite started, and which is still there) has the right ideas, but very little of it can be kept as code:

- `app/` is React in plain JavaScript; `backend/` is Express + MongoDB.
- It was not built for the sign-in and review model below.
- Brand pages can't be personalised, and only products can be approved.
- Nothing sends approved content to the central app.
- API hosts are hardcoded in three places.
- Build artifacts such as `backend/node_modules` were committed (untracked in Phase 0).

We are rewriting it in phases. Each phase is a GitHub milestone, and its issues are created only when that phase starts.

## Decisions
| Area | Choice |
|---|---|
| Frontends | React + TypeScript (Vite) |
| Services | FastAPI |
| Database | PostgreSQL |
| Media | Cloudinary (signed direct uploads) |
| Admin micro-frontends | Shazlo-One embeds each service's admin UI in an **iframe** |
| Vendor services | The Vendor Portal and Shazlo One's Vendors module are two microservices over one vendor database: vendor-api runs as a **seller app** (`/v1/auth`, `/v1/vendor/*`, port 8002) and an **admin app** (`/v1/admin/*`, port 8004), from one package ([ADR 0011](adr/0011-vendor-portal-and-vendors-module-as-microservices.md)) |
| Code and issues | This repo (`Shazlo-Pvt-Ltd/shazlo-vendor-portal-web`) |

## Repo layout
New code lives beside the legacy code:

```
shazlo-vendor-portal-web/
  app/, backend/            legacy; untouched until Phase 8 (app/ also hosts the consumer landing/waitlist)
  services/
    identity-api/           FastAPI: Shazlo-One admin users, roles, JWT (RS256) + JWKS
    vendor-api/             FastAPI: vendors, brand profiles, products, assets, reviews, outbox and publisher worker;
                            runs as the seller app (main.py) and the admin app (admin_main.py), ADR 0011
    central-stub/           FastAPI: stand-in for the central app's ingest API (ADR 0003), local dev and tests only
  apps/
    vendor-portal/          React+TS: vendor-facing app
    shazlo-one/             React+TS: admin shell (login, nav, iframe host)
    vendor-admin/           React+TS: vendor review module, loaded in a Shazlo-One iframe
  packages/
    ui/                     shared MUI theme/tokens
    py-auth/                Python: access-token verifier, JWKS client, FastAPI `require_role`
    py-security/            Python: passwords, rate limiter, client IP, refresh tokens, key ring and tokens, request signing
  docs/                     this roadmap, design docs, ADRs, runbooks
  docker-compose.yml        Postgres, Redis, Mailpit and the services (profiles) for local dev
```

## What carries over from the legacy code
These are used as reference only. None of the code is reused.

- Brand fields: `backend/models/Brand.js`.
- Product fields and the pending/approved/rejected states: `backend/models/Product.js`.
- Cloudinary upload stream: `backend/routes/upload.js`. It becomes signed direct uploads.
- Excel catalog columns: `app/src/components/CatalogUpload.jsx`.
- Approval UI layout (stat cards, status filter, per-seller tables, detail dialog): `app/src/AdminPortal.jsx`.
- Vendor dashboard sections: `app/src/Seller.jsx`.

## Phases
Each phase matches a milestone in this repo. The bullets are the proposed scope; the actual issues are filed when the phase starts.

Status (2026-12-26): Phases 0 to 4, 6 and 7 are delivered. Phase 5 (the vendor portal) is built on the real vendor-api in Build 2's design (#301); its browser tests against the real stack, with the accessibility checks (#223), are in `apps/vendor-portal/e2e-real`. Phases 6 (the Shazlo One shell) and 7 (its Vendors module) run on the real identity-api and vendor-api (#291), with browser tests against that stack (#346, #300); what is left around them is listed under each. Phase 8 has not started. One decision is still open from Phase 4: the central-app team has not signed off [ADR 0003](adr/0003-central-app-publishing-contract.md), so it is still `proposed` (issue #179). On 2026-12-30 the decision-maker chose shared Supabase Postgres tables for products and orders for now, and a products microservice later ([ADR 0012](adr/0012-shared-supabase-products-and-orders-tables.md)); their schemas, the project, credentials and the cut-over are not defined yet.

### Phase 0: Foundation & security hygiene
- Repo hygiene: untrack local env files and `node_modules`, fix `.gitignore`, and add `.env.example` files.
- Create the folder layout above and a root architecture README.
- Add `docker-compose.yml` with Postgres 16.
- CI: ruff + mypy + pytest for services; eslint + tsc + vitest for apps.
- Shared `packages/ui` theme.
- ADRs: iframe protocol, auth model, central-app publishing contract.

Delivered. The iframe protocol ([0001](adr/0001-iframe-postmessage-protocol.md)) and publishing contract ([0003](adr/0003-central-app-publishing-contract.md)) ADRs are still `proposed`; the auth model ([0009](adr/0009-auth-model.md)) is accepted.

### Phase 1: Identity API (Shazlo-One admins)
- FastAPI scaffold: pydantic-settings, SQLAlchemy 2 + Alembic, structured logging, `/health` and `/ready`; Redis and identity-api in docker-compose.
- `admins` and `roles` tables. Roles are `super_admin` and `vendor_reviewer`, extensible per service.
- Argon2 hashes and a seed CLI for the first `super_admin`, who must change the password at the first login.
- RS256 signing keys, `/.well-known/jwks.json` and a [key-rotation runbook](runbooks/jwt-key-rotation.md).
- Login, refresh (rotating refresh tokens in Redis, reuse detection), logout and change-password.
- Token exchange (`POST /v1/auth/token`): a 5-minute token for one service (never past the parent token's expiry), by the roles allowed for it. `GET /v1/me`.
- Admin user management (super_admin only): list, create, update, deactivate, reset password, `GET /v1/roles`.
- Rate limiting on auth endpoints (Redis), with trusted-proxy handling and a per-endpoint fail-open or fail-closed choice.
- `packages/py-auth`: the shared token verifier, JWKS client and `require_role` that every service uses.
- `packages/py-security`: password hashing, the rate limiter and client-IP detection shared by identity-api and vendor-api (ADR 0010).
- End-to-end test of the whole flow against Postgres and Redis, including key rotation with a token in flight.

Delivered. (The shared security code later moved from identity-api into `packages/py-security`, see Phase 2.)

### Phase 2: Vendor API core
- FastAPI scaffold using the same conventions as identity-api.
- Schema and migrations:
  - `vendors`: unique email; status pending/approved/rejected/suspended.
  - `vendor_users`.
  - `brand_profiles`: separate draft and published versions.
  - `products`: SKU unique per vendor.
  - `assets`.
  - `reviews`.
- Vendor auth: signup, login, refresh, email verification, and a set-password invite flow.
- Admin auth that verifies identity-api JWTs through JWKS. The reviewer is always taken from the token.
- Tests for auth and vendor data isolation.

Delivered (as the issues #72 to #87 and #113 to #114), with these differences from the list above:
- The shared security code was moved into `packages/py-security` and `packages/py-auth` learned extra claims (ADR 0010), so identity-api and vendor-api share one tested implementation.
- Beyond signup and login: forgot and set password, a staff team per vendor (invite, list, disable), an owner-invite command for the Phase 8 migration, email sending (console and SMTP backends), rate limits on every auth endpoint, vendor-api's own signing keys and JWKS.
- The schema also has `product_revisions` (an approved product keeps its live content while a revision is reviewed), per-revision variant prices, `review_events`, `vendor_status_events` and one-time `auth_tokens`.
- `openapi.json` is committed and checked, and a dev seed command creates a demo vendor. An end-to-end test walks the whole flow against Postgres and Redis.

### Phase 3: Vendor API catalog, media & review
- Brand profile: edit draft, submit for review, read the published version.
- Products CRUD. Editing an approved product creates a pending revision instead of changing the live one.
- Cloudinary signed uploads (per-vendor folder, size and type limits) and asset registration.
- Bulk Excel/CSV import with a validation report for each row.
- Review queue, draft-vs-published diff, approve, and reject with a required reason. Every decision is recorded in an audit trail.
- Approve, reject or suspend vendor accounts.

Delivered (as the issues #163 to #170), with these differences from the list above:
- Submitting is its own endpoint for the brand profile and for a product (`POST .../submit`): a revision has to reach the review queue somehow, and an edit stays editable until it is submitted.
- While a version is in review it is frozen by the database, so a brand profile opens a new draft and a product refuses edits (`product_in_review`) until the decision.
- Uploads are two calls (sign, then register after the browser uploaded): the server picks the file's name in the vendor's own folder, and what Cloudinary really stored (not what the browser says) decides.
- The import has three modes (`validate`, `import`, `all_or_nothing`), never overwrites a product, and importing the same file again creates nothing.
- Reviewers also get a list and a detail of vendors (`GET /v1/admin/vendors`), not only the three status changes; every decision carries the version the reviewer saw, so a review that changed under them is a `409`.
- Migration 0007 adds `review_events.detail` (what a decision changed, before and after), and `ReviewDecisionService.add_hook` is where Phase 4 writes the outbox row, inside the approval's transaction (the outbox writer is registered there).
- A dev seed fills a demo catalog with every state, and an end-to-end test walks the whole flow against Postgres and Redis.

### Phase 4: Central-app publishing
- Transactional outbox, written in the same transaction as the approval.
- Publisher worker: HMAC-signed pushes to `CENTRAL_API_URL`, idempotency keys, retries with backoff, and a dead-letter status.
- Unpublish and withdraw events.
- Stub central receiver for local dev, plus a contract doc to align with the central-app team.

*Update 2026-12-30:* for products and orders this push is to be replaced, for now, by shared Supabase Postgres tables ([ADR 0012](adr/0012-shared-supabase-products-and-orders-tables.md)); nothing changes in the code until their schemas and the cut-over are agreed.

Delivered (as the issues #179 to #189), with these differences from the list above:
- The worker is `python -m vendor_api.worker` (the `vendor-worker` compose service). It claims with `FOR UPDATE SKIP LOCKED`, sends an aggregate's events one at a time in version order, retries with the 30 s to 24 h backoff and marks an event `dead` after the 8th failed attempt. A request is cut off after 30 s, and a result is recorded only by the worker that still holds the claim (a claim token, migration 0009). The 30-day cleanup of `sent` rows keeps the latest row of each aggregate, which the outbox writer and the reconciliation read.
- A `401` does not kill the event: the key is the problem, not the event, so it stays `pending` and five in a row pause publishing (the contract and the ADR say so now).
- Besides the approval, archiving a live product and suspending, rejecting or reinstating a vendor also write events, in the same transaction as the change (a suspension withdraws, and a reinstatement restores, exactly what it hid).
- Reconciliation runs nightly inside the worker: it compares with the central app, writes the current state of what is behind at a version above everything sent and above what the central app holds, and a second run writes nothing. `python -m vendor_api.cli resync` re-sends the current state on demand without asking the central app, and writes new versions each time it runs.
- Admins get `GET /v1/admin/outbox` (find a stuck event), `GET /v1/admin/outbox/{id}` (its body and history), `POST .../retry` and `GET /v1/admin/outbox/stats`, and `/ready` carries the outbox counts. This needed one table more than planned, `outbox_event_log` (migration 0010), for the attempt history and the audit of a retry.
- The end-to-end test (`tests/test_e2e_publishing.py`) runs the whole flow against Postgres, Redis and the real stub: publish, withdraw, restore, the stub failing, a refused signature, one aggregate failing, a worker that crashes mid-send and a duplicate delivery. Operating it is in [runbooks/central-publishing.md](runbooks/central-publishing.md).

### Phase 5: Vendor Portal web
Status (2026-11-19): in progress. Merged so far: the scaffold (Vite, React Router, TanStack Query, the shared theme, `VITE_VENDOR_API_URL`), the typed API client generated from `openapi.json`, the security baseline (CSP and headers, safe rendering), the session (in-memory access token, silent renewal, route guards, blocked page), signup and email verification, sign in, forgot, set and reset password and accepting an invite (the emailed links carry the token in the URL fragment), sign out, the dashboard shell with an overview, the image uploader, the brand page editor with live preview and submit for review, the products list, the product create/edit form (variants, images, live and working versions, submit for review), the bulk import (template, validate first, a per-row report with a downloadable error CSV, then import), the team and account pages (the owner invites, resends, disables and enables staff; everyone sees their profile and changes their password), and the submission-status screen (every review with its status, the admin's reason as plain text and a link to fix it, refreshed every minute, plus the overview card). On the API side, `GET /v1/vendor/submissions` and the `review` block on brand-page outputs give the portal the outcome of each submission. Not merged yet: the end-to-end test and accessibility checks (#223). Where the code and this list differ, the code is right; `apps/vendor-portal/README.md` describes what the app does today.

Update (2026-11-29): #301 replaced these screens with Build 2's design ([docs/ui-plan/build2-on-main.md](ui-plan/build2-on-main.md)), keeping the behaviour and tests above and main's API client, session, security baseline and upload pipeline. It adds store details, commission and size charts on vendor-api's #265 routes (#281), Playwright journeys and axe checks (`apps/vendor-portal/e2e`), and a demo mode on mocks (`VITE_MOCK_API=on`). What the screens needed beyond that was built in vendor-api under #288, so the portal now uses `services/vendor-api/openapi.json` alone.

Planned scope:

- Scaffold: Vite, React Router, TanStack Query, typed API client, `VITE_VENDOR_API_URL`.
- Signup, login, verify and set-password screens, with route guards.
- Dashboard shell with a route for each section.
- Brand page editor with live preview and submit for review.
- Products: list, create/edit form, image upload, and bulk import with an error report.
- Submission status, showing the admin's reasons.
- Team (owner only: invite, resend, disable and enable staff) and account (profile, password change).

### Phase 6: Shazlo-One shell
Status (2026-12-26): delivered. The shell in `apps/shazlo-one` is the one from Build 2 (#301), which replaced the first Phase 6 shell (#303 to #311 and #313) at the owner's choice; that shell's audited hardening (the session store, the module host's token handling, the protocol channel, the security headers and fail-closed settings, the return-to check, admin management) was ported into it. [ADR 0001](adr/0001-iframe-postmessage-protocol.md) records the decision. `apps/shazlo-one/README.md` describes what the app does today. Browser (Playwright) tests of the shell framing the real Vendors module against the real stack landed in #346 (`apps/shazlo-one/e2e`, CI workflow `e2e-shazlo-one.yml`). A whole reviewer's session also runs on slow 3G, and items are opened from the queue by clicking them (`work.spec.ts`, `slow3g.spec.ts`; #300, #483). The production module registry is `apps/shazlo-one/registry/production.json` (#350); deploying it is #444 ([go-live.md](go-live.md)). [ADR 0001](adr/0001-iframe-postmessage-protocol.md) is still `proposed`.

- Scaffold, admin login against identity-api, and session handling.
- Module registry and a nav that only shows the modules an admin's roles allow.
- Iframe host with a postMessage protocol:
  - The child sends `ready`, and the shell replies with `auth` and a short-lived token.
  - Messages go only to the registered origin.
  - Token refresh and navigation/title sync.
  - The child can send `logout` and `toast` to the shell.
- Admin user management UI.

### Phase 7: Vendor admin module
Status (2027-01-01): delivered (#301; #314, #318 to #320, #327 to #330, #337, #421, #431). The module runs only inside Shazlo One (frame-ancestors names the shell, its token comes only through the ADR 0001 protocol) and every screen reads vendor-api's admin app ([ADR 0011](adr/0011-vendor-portal-and-vendors-module-as-microservices.md)). The shell's browser tests work through the module on the real stack (#346, #445, #483, #300).

Built since the delivery: the seller's size chart on a product review (#439, #506; `ProductSizeChart.test.tsx`), and commission rates that follow rules kept in the database (the first half of #351, [A18](decisions/answers-2026-12-30.md)).

Not built:

- changing the owner's email on approval, and a blocked-sellers check: #438 is not answered, and the default built meanwhile (#516) is the reviewer's "own work" tick with the owner's email read-only;
- the deciding admin's name in the module's histories, which say "Reviewer" (#446: it is to come from single sign-on, #402).

Dropped (#351, 2027-01-02): comparing a resubmission with the version sent back. This is the suggested option of the follow-up on the issue, not an answer from the frontend owner, and can be reversed ([record](decisions/catalog-and-review.md#351-commission-precision-and-sent-back-comparison)).

Decided (#443, 2026-12-30): the UI offers no way to copy an API payload. The Publishing page's "Copy payload" button and its raw payload view are gone, and the shell frames every module with `allow=""` again (#507's registry `allow` field is removed).

Original plan:

- Scaffold. It accepts auth only through postMessage from the Shazlo-One origin and sets `Content-Security-Policy: frame-ancestors`.
- Review queue with stats and filters.
- Item review: brand-page preview, images, product details, diff, and approve/reject with a reason.
- Vendor management.
- Publishing status for each item, with retry.
- Playwright end-to-end smoke test.

### Phase 8: Migration & cutover
Status: not started. The `invite-owner` command it needs exists (Phase 2).

- Migrate `brands` and `products` from MongoDB to Postgres.
- Send invite emails so migrated vendors can set passwords.
- Deploy services and apps with per-environment config and domains.
- Remove the legacy seller/crm routes from `app/` and the vendor/admin parts of `backend/`. Keep the consumer landing/waitlist until it gets its own migration.

### Phase 10: Device testing & polish
Status (2026-12-25): started. Every screen is checked on phones, tablets and laptops for each pull request: [device-testing.md](device-testing.md). Work: [milestone](https://github.com/Shazlo-Pvt-Ltd/shazlo-vendor-portal-web/milestone/11).

- Fix what the device checks and the audits find.
- Decide whether and how to A/B test (https://github.com/Shazlo-Pvt-Ltd/shazlo-vendor-portal-web/issues/453).
- Check by hand, on a real phone, what no emulator can show (https://github.com/Shazlo-Pvt-Ltd/shazlo-vendor-portal-web/issues/454).

### Phase 11: Orders, stock & returns
Status: not started. Work: [milestone](https://github.com/Shazlo-Pvt-Ltd/shazlo-vendor-portal-web/milestone/12).

- A stock count per size, and the commission event the customer app needs.
- Orders reach the seller, who accepts, packs and hands over; returns and cancellations come back.
- Order operations in Shazlo One, then a cash order end to end across both systems.

### Phase 12: Razorpay, statements & payouts
Status: not started. Needs Phase 11. Work: [milestone](https://github.com/Shazlo-Pvt-Ltd/shazlo-vendor-portal-web/milestone/13).

- Decide how vendors are paid (https://github.com/Shazlo-Pvt-Ltd/shazlo-vendor-portal-web/issues/463).
- A test-mode order, refund and webhook against Razorpay, end to end.
- Statements and payouts for sellers.

## How we work
1. All phases exist as milestones.
2. When a phase starts, its issues are drafted, reviewed, and then filed under its milestone.
3. Each issue gets its own branch (`phase-N/<issue#>-<slug>`) and a PR that references `Closes #N`.
4. Once a phase is closed, the next phase's scope is adjusted for anything learned, and its issues are filed.

## Open items
- Central-app sign-off of the ingestion contract. The contract is written ([ADR 0003](adr/0003-central-app-publishing-contract.md) and [the contract folder](adr/0003-contract/README.md)) and vendor-api and `central-stub` implement it; what is open is the central-app team confirming the answers in the ADR (issue #179), after which the ADR becomes `accepted`. Also open: the final category and fabric lists. For products and orders, [ADR 0012](adr/0012-shared-supabase-products-and-orders-tables.md) replaces this with shared Supabase tables for now; its open questions (schemas, owner of the migrations, project, logins, timing) are the next step.
- Hosting: the FastAPI services, Postgres and Redis go on one virtual machine with Docker Compose ([`deploy/`](../deploy/compose.prod.yml), [go-live.md](go-live.md), #444). The provider is not chosen, and nothing is deployed. Needed by Phase 8.
- Whether the service behind `/v1/seller-signup/` (called by the legacy sign-up form, removed in #384) holds vendor data we must migrate.

## Definition of done
- Every PR has green CI.
- Services are tested against a Postgres test DB for:
  - auth
  - vendor isolation
  - review state transitions
  - outbox → publisher, against the stub receiver
- End-to-end, run locally with docker-compose:
  1. A vendor signs up, edits their brand page, adds a product with images, and submits.
  2. An admin logs into Shazlo-One and opens the Vendor module.
  3. The admin approves one item and rejects another with a reason.
  4. The stub central receiver gets exactly the approved payload, and the vendor sees both statuses.
