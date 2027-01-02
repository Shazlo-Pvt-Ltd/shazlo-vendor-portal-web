# vendor-api

FastAPI service for vendors, brand profiles, products, assets, reviews and publishing to the central app. See the [roadmap](../../docs/ROADMAP.md) (Phases 2 to 4, all delivered), [ADR 0009](../../docs/adr/0009-auth-model.md) for the auth model, [ADR 0010](../../docs/adr/0010-shared-security-package.md) for what it shares with identity-api, [ADR 0003](../../docs/adr/0003-central-app-publishing-contract.md) for publishing, and the runbooks: [rotate the JWT signing key](../../docs/runbooks/jwt-key-rotation.md), [rotate the central-app signing key](../../docs/runbooks/central-api-key-rotation.md) and [run and repair publishing](../../docs/runbooks/central-publishing.md).

## What it does today (Phases 2 to 4)

- **Vendor accounts:** signup with email verification, login, refresh (rotating tokens with reuse detection), logout, change-password, forgot and set password.
- **A team per vendor:** the owner invites staff, lists, disables and enables them; invites and resets go by email.
- **Vendor-scoped data isolation**, with helpers and tests that fail when a route or table skips the rule.
- **Admin API** (`/v1/admin/*`, the admin app on port 8004): accepts only identity-api tokens, verified through its JWKS. It serves the review queue and decisions, vendor accounts, the outbox and the admins' home summary (`GET /v1/admin/summary`, and `GET /v1/admin/module-summary` for Shazlo One).
- **Its own tokens and keys:** vendor-api signs vendor tokens with its own key and serves its own JWKS.
- **The schema** for vendors, users, tokens, brand profiles, products (identity and revisions), assets, reviews and the outbox.
- **A brand page per vendor:** edit a draft, submit it for review, read the published version.
- **A catalog:** products with variants and images, where editing a live product makes a pending revision and never changes what is live; a bulk import from `.xlsx` or `.csv` with a report for every row.
- **Image uploads** straight to Cloudinary with a signature made here, and a record of each image.
- **Review:** a queue for reviewers with the exact fields that changed, approve and reject (a reason is required) with an audit trail.
- **What happened to what I submitted:** every brand page version carries its review (status, reason, times), and one call lists the vendor's reviews with the admin's reasons, never who decided.
- **Vendor accounts:** approve, reject and suspend, with sessions ended at once and an email to the vendor.
- **Central-app publishing (Phase 4):** every approval writes its contract-checked event to the outbox in the same transaction, and so do archiving a live product and suspending, rejecting or reinstating a vendor (what shoppers stop or start seeing again). A worker (`python -m vendor_api.worker`, the `vendor-worker` compose service) sends the events with HMAC-signed requests, retries with backoff and marks an event `dead` after the 8th failed attempt; it also reconciles with the central app every night, and `python -m vendor_api.cli resync` re-sends the current state on demand. Admins can find, read and retry events through `/v1/admin/outbox`.

Each part is described below. `tests/test_e2e_catalog.py` walks the whole flow against Postgres and Redis, and [Try the review flow](#try-the-review-flow-locally) does it by hand.

## Two apps, one database (ADR 0011)

vendor-api is one package that runs as **two apps**, so the Vendor Portal and Shazlo One's Vendors module are separate deployables that share data, not code paths:

| App | Entry point | Port | Serves | Accepts | CORS |
|---|---|---|---|---|---|
| **Seller app** (the Vendor Portal's backend) | `vendor_api.main:app` (`create_seller_app`) | 8002 | `/v1/auth`, `/v1/vendor/*`, `/v1/public/*`, the vendor JWKS, `/health`, `/ready` | vendor-api tokens only | `CORS_ALLOWED_ORIGINS` (the portal), with credentials |
| **Admin app** (the backend of Shazlo One's Vendors module) | `vendor_api.admin_main:app` (`create_admin_app`) | 8004 | `/v1/admin/*`, `/health`, `/ready` | identity-api tokens only | `ADMIN_CORS_ALLOWED_ORIGINS` (the module and the shell), no credentials, `GET`/`POST` only |

- **One database, one migration chain, one worker.** Both apps write the same tables, so an approval still writes its central-app event in the same transaction (ADR 0003). Migrations run once (`alembic upgrade head` from either), and `vendor-worker` delivers what both write.
- **Each app holds only what its routes need.** The admin app holds no vendor signing key, no payout key and no rate-limit key: it issues no tokens, reads payout details masked, and ends a suspended vendor's sessions through the refresh store alone. The seller app holds no identity-api verifier. `tests/test_surfaces.py` and `tests/test_route_auth_coverage.py` pin both.
- **Settings both must share:** the database (each app logs in as its own user: see below), `REDIS_URL` (the admin app ends vendor sessions in the seller app's refresh store; a different Redis ends nothing; each app records a fingerprint of `REDIS_URL` and `OUTBOX_EVENTS_ENABLED` in `app_deployment_markers` at startup, and in production `/ready` has a `shared_settings` check that fails with `REDIS_URL differs` or `OUTBOX_EVENTS_ENABLED differs` when the other app's row disagrees; after changing either, restart both apps. Gate a deploy on `/health`, not `/ready`: while one app has restarted with a new value, both report not ready until the other follows, so a platform that holds a deploy until `/ready` passes would never let the change through. Change the value on both apps in one release), `OUTBOX_EVENTS_ENABLED`, `JWT_ISSUER` (the seller app's, so the check that it differs from `IDENTITY_ISSUER` runs in both), SMTP and `PORTAL_BASE_URL` (the admin app emails vendors).
- **Failures stay apart.** Stopping the admin app leaves the portal working; stopping the seller app leaves the Vendors module working. The shared Postgres is the one common failure: if it goes down both apps do, while Shazlo One's shell stays up (identity-api has its own database).
- **Neither group of routers imports the other** (`tests/test_surface_boundaries.py`). What both need lives in `api/common.py` and `api/views.py`.

### Events from Core (the events app)

`vendor_api.events_main:app` (port 8005, `vendor-events-api` in compose) serves `POST /internal/v1/events`, `/health` and `/ready`, and nothing else. It builds the portal's read copy of orders (`vendor_orders`, `vendor_order_items`) and emails the seller about a new order and an overdue confirmation. The contract, signing and answers are in [`contracts/`](../../contracts/README.md).

- **Never publish it.** Core reaches it on the private network. No public hostname or proxy rule may route to port 8005; the seller and admin apps do not have the route.
- **Settings:** `DATABASE_URL` (its own login), `INTERNAL_HMAC_SECRET_INBOUND` (the secret Core signs with, at least 32 characters; Core calls it `INTERNAL_HMAC_SECRET_OUTBOUND`), `INTERNAL_HMAC_KEY_ID_INBOUND` (the `X-Shazlo-Key-Id` Core sends with it, `k1` unless set), the SMTP settings and `PORTAL_BASE_URL`, and the required `REDIS_URL` (unused).
- **Repeated and late events are harmless:** event ids are stored once, and an order's status, version and times are worked out from everything received about it, also what arrived before the order.
- **Account deletion:** `customer.deleted` blanks the name, phone and address, also on an order that arrives afterwards. Events themselves are not kept.
- **Emails** are sent after the commit and retried in memory, like the other apps': a process that stops in between loses the email, not the order.

### Order actions (#458, design 5.5 and 6)

The web apps read orders from the copy and change nothing in it: an action is a signed command to Core (ADR 0008), the answer carries Core's new state, and the copy follows when Core's event arrives.

- **Seller:** another vendor's order is the same `404` as none. The customer's phone is in the detail only while the order is `confirmed`, `shipped`, `delivered`, `return_requested` or `returned`. 120 actions per minute per user.
- **Who did it:** `vendor_order_actions` gets a `requested` row before Core is asked, then `done`, `refused`, `unconfirmed` or `not_sent`; Core also gets `X-Actor`.
- **Errors:** Core's refusal code (`payment_pending`, `invalid_transition`, ...) with plain words, or `503 service_unavailable`, whose message says whether the change may have been saved.
- **Refunds** need an `Idempotency-Key` header (a UUID): a new one per refund meant, the same one to try again.
- Return decisions are not built: no event gives a return's id.

### One database, a login per app (migration 0012)

The seller app, the admin app, the worker and the events app log in to the shared database as four users, each a member of one group role with only that app's table rights. The owner of the tables runs the migrations and the CLI and is none of them. So a bug or a break-in in one app cannot do what only another may: the admin app cannot read or change a seller's password or sign-in tokens, the seller app cannot decide a review, approve or publish its own products and brand page, mark an event sent or write the delivery log, the worker writes nothing but the outbox, and no app can truncate a table, disable a trigger or change the schema.

| Login (default name) | Group role | Password from | Used by |
|---|---|---|---|
| `vendor_seller_app` | `vendor_seller` | `VENDOR_SELLER_DB_PASSWORD` | the seller app (`vendor-api`) |
| `vendor_admin_app` | `vendor_admin` | `VENDOR_ADMIN_DB_PASSWORD` | the admin app (`vendor-admin-api`) |
| `vendor_worker_app` | `vendor_worker` | `VENDOR_WORKER_DB_PASSWORD` | the worker (`vendor-worker`) |
| `vendor_receiver_app` | `vendor_receiver` | `VENDOR_RECEIVER_DB_PASSWORD` | the events app (`vendor-events-api`) |
| the owner (`POSTGRES_USER` locally) | | | `alembic`, the CLI (`vendor-cli`) |

- **Make them** after migrating, as the owner: `python -m vendor_api.cli db-logins` (`--app seller` for one). It creates each login (or sets a new password), makes it a member of its group only, and refuses a login that already has more (superuser, create role, another app's group). Passwords come from the environment, never the command line, are at least 16 characters and **may only hold letters, digits and `- . _ ~`** (they go into each app's `DATABASE_URL`, where `@ / : ? # %` break the URL; `openssl rand -hex 24` is fine); db-logins refuses any other, and the example passwords of the root `.env.example` unless `ENV` is `dev` or `test`. Postgres gets only each password's SCRAM verifier, so no password can end up in the server's logs. `VENDOR_<APP>_DB_USER` renames a login. Run it after `alembic upgrade head`: before that it stops with "the database is not migrated at all ... run `alembic upgrade head`". **In production the owner needs `CREATEROLE`**, for both steps: migration `0012` creates the three group roles and `db-logins` creates the logins (a managed Postgres owner without it fails with `permission denied to create role`; grant it once, or create the group roles by hand and let `0012` skip them).
- **The rights** are a table in `migrations/versions/0012_app_roles.py`, narrowed by `0017_narrower_app_rights.py`: the seller app may open a pending review and record its own `submitted` event, but not change or decide one; it may write only the `product.unpublished` event of a product it archived; it may create, edit and submit drafts and archive products, but a trigger refuses it any `approved` or `rejected` status, a change of `live_revision_id`, a published brand page or `published_at` (only a review decides those). These checks hold the seller login and `SET ROLE vendor_seller`, never the owner of the tables (the CLI, `resync`, data fixes), even an owner without superuser that created the roles. The admin app reads every column of `vendor_users` but `password_hash`. A new table needs its line in its own migration, or no app can use it; `tests/test_db_roles.py` pins the whole matrix and what each app is refused, and fails on a table without a line.
- **What the seller login may write, row by row** (`0018`, triggers like `0017`'s): it signs a vendor up `pending` and never changes one; it proposes a commission and never agrees, sends back or changes the agreed one; the only status event it writes is sign-up's, and the only change events are its own users' saves, clears and proposals; it cannot change a user's vendor, role or email, disable an owner or give an existing vendor one; it only spends an unused token; it finishes a pending upload but never changes a `ready` or `deleted` image, and submits nothing that shows an unfinished one; it cannot rename a product's SKU or a variant; it writes only its own deployment marker. Rows of other vendors stay in reach: one login serves every vendor.
- **Every test runs as the app's role:** the seller app's requests as `vendor_seller`, the admin app's as `vendor_admin`, the worker's jobs as `vendor_worker`, the events app's requests as `vendor_receiver` (`tests/support.py`, `as_role`). A right an app lacks fails in the tests, not first in a deployment.
- **Production refuses an all-powerful login.** With `ENV=prod`, `/ready` has a `database_role` check that fails (503) while the app's login is a superuser, owns the tables (or is a member of their owner), may create tables, roles or databases, or bypasses row security; the worker refuses to start with such a login. It also refuses, when publishing is on, a login that is not in `vendor_worker` or is in another app's group. `/ready` also has an `app_group` check: the login must be a member of this app's group and no other's, so the admin app started on the seller login (which is not over-powered) is not ready, with `the admin app's login is not a member of vendor_admin`. Locally (`ENV=dev`) the owner still works, so `.venv` runs need no logins.

## Quick start: from nothing to a signed-in vendor

You need Python 3.12+ and Docker. From the repository root:

```sh
cp .env.example .env                       # set POSTGRES_PASSWORD
docker compose up -d                       # Postgres, Redis and Mailpit (the email catcher)
cd services/vendor-api
python -m venv .venv && . .venv/bin/activate
pip install --require-hashes -r requirements-dev.txt   # third-party packages, hash-locked
pip install --no-deps -r requirements-shared.txt        # packages/py-auth and py-security, from the repository path
pip install --no-deps -e .
cp .env.example .env                       # put the same POSTGRES_PASSWORD into DATABASE_URL
python -m vendor_api.cli generate-key      # writes ./.keys/<kid>.pem; JWT_KEYS_DIR in .env points there
alembic upgrade head
python -m vendor_api.cli seed-dev          # a demo vendor, its catalog, and two more vendors
uvicorn vendor_api.main:app --reload --port 8002 --no-proxy-headers          # the seller app
uvicorn vendor_api.admin_main:app --reload --port 8004 --no-proxy-headers    # the admin app (needs IDENTITY_* in .env)
```

**Updating the lock.** `requirements-dev.txt` (CI and local development, also holding central-stub's dependencies for the publishing end-to-end test) and `requirements.txt` (the image) pin every third-party package, including py-auth's and py-security's, to one version with its hashes; `pyproject.toml` keeps the ranges. After changing a dependency in `pyproject.toml` (or in a shared package's), run `pip install uv && bash .github/scripts/lock-python.sh` from the repository root and commit the locks with the change. It skips releases younger than 7 days; the script's header shows how to let a security fix through. Dependabot bumps the locks pin by pin; if its PR fails services-ci's install or `pip check`, run the script on its branch.

Then, in another terminal:

```sh
curl localhost:8002/health                 # {"status": "ok"}
curl localhost:8002/ready                  # Postgres and Redis
# Sign in as the seeded owner (local-only password: demo-password-1234):
curl -s localhost:8002/v1/auth/login -H 'content-type: application/json' \
  -d '{"email": "owner@demo-brand.test", "password": "demo-password-1234"}'
```

**Or sign up as a new vendor:** `POST /v1/auth/signup` (try it at <http://localhost:8002/docs>), then open Mailpit at <http://localhost:8025>, copy the token from the link (`...#token=<token>`) and `POST /v1/auth/verify-email` with `{"token": "<token>", "password": "<the sign-up password>"}`; now you can log in.

- **`seed-dev`** creates one approved vendor `demo-brand` with a verified owner (`owner@demo-brand.test`) and a staff user (`staff@demo-brand.test`), both with one password: `demo-password-1234`, a **local-only** default (set your own with `--password` or `SEED_VENDOR_PASSWORD`). The command never prints a password, runs only with `ENV=dev`, and is safe to run twice: it never changes anything that exists.
- **`seed-dev` also fills a demo catalog**, so every screen and admin endpoint has something to show:
  - **Demo Brand** (approved): a published brand profile and a newer version in review, and three products: `KURTA-DEMO-01` (approved, with an edit in review), `TOTE-DEMO-03` (a first submission in review), `SCARF-DEMO-02` (a draft) and the images they use.
  - **Demo Pending Brand** (`owner@demo-pending.test`, pending): a brand profile in review, the first submission of an application. A pending vendor can sign in.
  - **Demo Suspended Brand** (`owner@demo-suspended.test`, suspended): its owner cannot sign in.
  - That leaves **four pending reviews** in `GET /v1/admin/reviews` and one pending vendor in `GET /v1/admin/vendors`. The extra owners use the same seed password. Running it again changes nothing.
  - **Central-app events:** the seed's two approvals (the published brand profile and the live kurta) have their `*.published` events in `outbox_events`, as an approval through the API would, so approving the pending reviews continues their versions. With `OUTBOX_EVENTS_ENABLED=false` it writes none, like the app.
  - **A reviewer** is not created here: reviewers are identity-api admins. Seed identity-api (`python -m identity_api.cli seed`) and use the token of the `super_admin` it creates; a `super_admin` passes every reviewer check. A dedicated `vendor_reviewer` is made through identity-api's admin API.
- If `generate-key` printed a `JWT_SIGNING_KID`, put it in `.env` (it is only needed with more than one key). The app refuses to start without a signing key.
- To also run identity-api (admin tokens for `/v1/admin/*` on the admin app) see the [root README](../../README.md), Local development. Both apps start without it: the admin app fetches identity-api's keys on the first admin token.

## Try the review flow locally

With both vendor-api apps and identity-api running (see the root README, Local development) and `seed-dev` done. Admin calls go to the admin app on 8004, vendor calls to the seller app on 8002. `$VENDOR` is a vendor token (the `access_token` of a login), `$ADMIN` an identity-api token for the seeded admin with `aud` `vendor-api` (`POST /v1/auth/token` on identity-api).

```sh
# What is waiting, oldest first (four reviews after seed-dev):
curl -s localhost:8004/v1/admin/reviews -H "authorization: Bearer $ADMIN"
# One of them with the exact fields that changed (and `content.version`, which you send back):
curl -s localhost:8004/v1/admin/reviews/<id> -H "authorization: Bearer $ADMIN"
# Approve it, or reject it with a reason:
curl -s -X POST localhost:8004/v1/admin/reviews/<id>/approve -H "authorization: Bearer $ADMIN" \
  -H 'content-type: application/json' -d '{"version": 2}'
curl -s -X POST localhost:8004/v1/admin/reviews/<id>/reject -H "authorization: Bearer $ADMIN" \
  -H 'content-type: application/json' -d '{"version": 2, "reason": "The logo is too small to read."}'
# As the vendor: the page shoppers see now, and the catalog:
curl -s localhost:8002/v1/vendor/brand-profile/published -H "authorization: Bearer $VENDOR"
curl -s localhost:8002/v1/vendor/products -H "authorization: Bearer $VENDOR"
# Vendor accounts: the pending application, then approve or suspend it:
curl -s localhost:8004/v1/admin/vendors -H "authorization: Bearer $ADMIN"
curl -s -X POST localhost:8004/v1/admin/vendors/<id>/approve -H "authorization: Bearer $ADMIN" \
  -H 'content-type: application/json' -d '{}'
```

Each approval also writes its central-app event to `outbox_events` in the same transaction (see "Writing events" below); a rejection writes none. Every request body has an example in the OpenAPI document at <http://localhost:8002/docs> ("Try it out"). Image uploads need Cloudinary credentials (`CLOUDINARY_*`, see Settings); without them the asset endpoints answer `503` and everything else works.

## Endpoints

The live references are the OpenAPI documents at <http://localhost:8002/docs> (the seller app) and <http://localhost:8004/docs> (the admin app); dev only, off when `ENV=prod`. **The committed copies are `openapi.json` (seller app, read by `apps/vendor-portal`) and `openapi.admin.json` (admin app, read by `apps/vendor-admin` and the Shazlo One shell).** A test fails when either is stale: regenerate both with `python -m vendor_api.cli export-openapi` and commit them (`--check` only verifies; `--surface seller|admin` does one).

| Group | Endpoints | Accepts |
|---|---|---|
| Health | `GET /health`, `GET /ready` (both apps) | anyone |
| Keys | `GET /.well-known/jwks.json` (seller app) | anyone |
| Vendor auth | `POST /v1/auth/signup`, `verify-email`, `resend-verification`, `login`, `refresh`, `logout`, `change-password`, `forgot-password`, `set-password` | anyone, or a vendor token for `change-password` |
| Vendor | `GET /v1/vendor/me`; `GET`/`PUT /v1/vendor/brand-profile`, `POST /v1/vendor/brand-profile/submit`, `GET /v1/vendor/brand-profile/published`; `POST`/`GET /v1/vendor/users`, `PATCH /v1/vendor/users/{id}`, `POST /v1/vendor/users/{id}/resend-invite` (owner only); `GET`/`POST /v1/vendor/products`, `GET`/`PUT`/`DELETE /v1/vendor/products/{id}`, `POST /v1/vendor/products/{id}/submit`; `POST /v1/vendor/assets/sign`, `POST /v1/vendor/assets`; `POST /v1/vendor/products/import`, `GET /v1/vendor/products/import/template`; `GET /v1/vendor/submissions`; `GET /v1/vendor/store-details`, `PUT /v1/vendor/store-details/{brand,contact,delivery,returns,payment,payout,business}` (`payout` and `business` owner only); `GET /v1/vendor/commission`, `POST /v1/vendor/commission/proposal` (owner only); `GET`/`PUT /v1/vendor/size-charts/{group}`; `GET /v1/vendor/orders`, `GET /v1/vendor/orders/{id}`, `GET /v1/vendor/orders/{id}/events`, `POST /v1/vendor/orders/{id}/{confirm,cancel,ship}` | vendor-api tokens only |
| Public | `GET /v1/public/ifsc/{code}`, `GET /v1/public/commission-rules` | anyone (limited per IP) |
| Admin | `GET /v1/admin/me`, `GET /v1/admin/queue`, `GET /v1/admin/reviews`, `GET /v1/admin/reviews/{id}`, `GET /v1/admin/vendors`, `GET /v1/admin/vendors/{id}`, `POST /v1/admin/vendors/{id}/approve`, `POST /v1/admin/vendors/{id}/reject`, `POST /v1/admin/vendors/{id}/suspend`, `POST /v1/admin/vendors/{id}/request-info`, `GET /v1/admin/vendors/{id}/products`, `POST /v1/admin/reviews/{id}/approve`, `POST /v1/admin/reviews/{id}/reject`; `GET /v1/admin/outbox`, `GET /v1/admin/outbox/stats`, `GET /v1/admin/outbox/{id}`, `POST /v1/admin/outbox/{id}/retry`, `POST /v1/admin/outbox/retry-dead`; `GET /v1/admin/vendors/{id}/store-details`, `GET /v1/admin/vendors/{id}/size-charts/{group}`, `GET /v1/admin/vendors/{id}/commission`, `POST /v1/admin/vendors/{id}/commission/{approve,send-back,set}`, and `?commission=` on `GET /v1/admin/vendors`; `GET /v1/admin/summary` (the figures, #299) and `GET /v1/admin/module-summary` (the same figures in Shazlo One's shared `ModuleSummary` shape, for its Home and sidebar badge; ADR 0011); `GET /v1/admin/orders`, `POST /v1/admin/orders/{id}/{deliver,cancel,payment-collected,delivery,refund}` | identity-api tokens only (`vendor_reviewer` or `super_admin`) |

The sections below describe each group.

## Cookies and CORS (local development)

- The **refresh token** is an `HttpOnly` cookie named **`__Host-vendor_refresh`**, path `/`, never in a response body. Browsers accept a `__Host-` name only from this host itself, so no other host under the parent domain can set it ([ADR 0009](../../docs/adr/0009-auth-model.md)). With `COOKIE_SECURE=false` it is `vendor_refresh` on path `/v1/auth`; with `true` that name is never read, and is expired whenever a session is set or cleared (a session that has only the plain cookie has to sign in again). identity-api uses `__Host-identity_refresh`. **The names differ on purpose:** both services run under one parent domain in production and share a Redis, so equal names would overwrite each other's cookie (and equal Redis prefixes would mix their sessions: vendor-api's are `vendor:`, identity-api's `identity:`).
- `COOKIE_SECURE=true` (the default) works on `http://localhost` in Chrome and Firefox (Chrome takes the `__Host-` name there too). Safari and curl do not treat localhost as secure: set `COOKIE_SECURE=false` locally for them. Never in production. `SameSite=Strict` works because the portal (`http://localhost:5174`) and this API (`http://localhost:8002`) are the same site. The cookie is **host-only** (no `Domain` attribute, and no setting for one): the browser sends it back only to this service, never to identity-api or another `*.shazlo.store` host. `ENV=prod` refuses `COOKIE_SECURE=false`.
- **CORS:** the portal's exact origin must be in `CORS_ALLOWED_ORIGINS` (comma separated, no wildcard: credentials are allowed), and its requests need `credentials: "include"` so the cookie reaches `/v1/auth/refresh` and `/v1/auth/logout`. Those two endpoints also check `Origin` (or `Referer`) against the same list, as a CSRF guard.

## Layout

```
vendor_api/
  app.py        create_seller_app(): the seller app (settings and readiness checks can be injected in tests)
  admin_app.py  create_admin_app(): the admin app, /v1/admin/* only (ADR 0011)
  app_common.py what both apps build the same way: database, Redis, email, outbox writer, middleware
  main.py       `app = create_seller_app()` for uvicorn (port 8002)
  admin_main.py `app = create_admin_app()` for uvicorn (port 8004)
  worker.py     `python -m vendor_api.worker`: the publisher worker (delivery, upkeep, nightly reconciliation)
  cli.py        generate-key, generate-payout-key, seed-dev, send-test-email, invite-owner, resync, db-logins, set-commission-rules, export-openapi
  openapi.py    the two OpenAPI documents (committed as ../openapi.json and ../openapi.admin.json)
  api/          routers: health, jwks, auth, vendor (me), team, brand_profile, products, product_import, assets,
                submissions (vendor side); admin, admin_reviews, admin_vendors, admin_outbox (admin side);
                vendor auth dependencies in deps.py; what both groups share in common.py and views.py
  core/         settings, JSON logging, request-ID middleware, error handlers, security wiring, validation helpers
  db/           models, declarative base (constraint naming convention), async engine and sessions,
                vendor-scoped queries (scoped.py)
  migrations/   Alembic env and versions `0001` onwards (runs on a sync psycopg engine)
  services/     business logic, free of HTTP concerns: signup, auth, credentials, team, email, brand profiles,
                products, import, assets and Cloudinary, review queue, diff and decisions, vendor accounts,
                submissions, central events, outbox, publisher, reconciliation, seed
```

The logging, request-ID middleware and error handlers are copies of identity-api's (ADR 0010). The security code (keys, tokens, sessions, rate limits, passwords, request signing) comes from `packages/py-security`, and token verification from `packages/py-auth`; both are installed from the repository path through `requirements-shared.txt`.

## Settings

Read from the environment (and `.env`). Names are the upper-case field names. Full list with comments in [`.env.example`](.env.example).

| Setting | Default | Notes |
|---|---|---|
| `DATABASE_URL` | none (required) | `postgresql://`, `postgresql+asyncpg://` or `postgresql+psycopg://`. `prod` refuses to start unless it verifies the server: add `?sslmode=verify-full&sslrootcert=<CA file>`. Also refused in `prod`: the example passwords of the root `.env.example` |
| `DATABASE_ALLOW_PRIVATE_WITHOUT_TLS` | `false` | The opt-out in `prod`, for a database reached over a Unix socket, localhost or a private network only (a URL naming any other host is still refused) |
| `REDIS_URL` | none (required) | `redis://` or `rediss://` |
| `ENV` | none (required) | `dev`, `test` or `prod`; `prod` turns off `/docs` and refuses unsafe settings. Every deployment must set it |
| `LOG_LEVEL` | `INFO` | |
| `CORS_ALLOWED_ORIGINS` | `http://localhost:5174` | the seller app's: comma separated; credentials allowed for these only. The portal only. Exact origins (no path, no wildcard); in `prod` the seller app refuses to start unless they are public `https` ones |
| `ADMIN_CORS_ALLOWED_ORIGINS` | `http://localhost:5193,http://localhost:5192` | the admin app's (ADR 0011): the Vendors module and the Shazlo One shell (which reads `/v1/admin/module-summary` for its Home and badge). Exact origins (no path, no wildcard); bearer tokens only, no credentials; the admin app refuses plain `http` ones in prod. `docker-compose.yml` adds the preview ports (4193, 4192) |
| `COOKIE_SECURE` / `COOKIE_SAMESITE` | `true` / `strict` | refresh-token cookie (host-only); `none` requires `COOKIE_SECURE=true`; prod requires `COOKIE_SECURE=true` |
| `JWT_ISSUER` | `http://localhost:8002` | `iss` of the tokens vendor-api issues; prod requires this service's public `https://` URL (not localhost), and it must always differ from `IDENTITY_ISSUER` |
| `JWT_KEYS_DIR` / `JWT_KEYS` | none (one is required) | RS256 keys: a directory of `<kid>.pem` files and/or JSON `{"<kid>": "<PEM>"}` |
| `JWT_SIGNING_KID` | unset | the key that signs; needed with several keys, the others are only published |
| `ACCESS_TOKEN_TTL_SECONDS` | `900` | 1 to 3600 |
| `ARGON2_MEMORY_COST_KIB` / `ARGON2_TIME_COST` / `ARGON2_PARALLELISM` | `19456` / `2` / `1` | password hashing cost (OWASP baseline); changing it rehashes each password at its next login, so `prod` refuses a memory and time cost under every one of OWASP's equivalent settings (47104 KiB with 1 pass, 19456 with 2, 12288 with 3, 9216 with 4, 7168 with 5; at least 1 lane) |
| `PASSWORD_MIN_LENGTH` | `12` | the longest accepted is 128; `prod` refuses less than 12 |
| `IDENTITY_JWKS_URL` / `IDENTITY_ISSUER` | unset | where admin tokens come from (identity-api). Both or neither; https outside dev. **The admin app refuses to start without them**; the seller app and the worker never read them |
| `RATE_LIMIT_*` | see Rate limits | `"<limit>/<window seconds>"` per endpoint, e.g. `RATE_LIMIT_SIGNUP_IP=10/3600` |
| `RATE_LIMIT_FAIL_CLOSED` | see Rate limits | endpoints that answer `503` when Redis is down |
| `RATE_LIMIT_HMAC_KEY` | random per process | **the seller app requires it in prod** (the admin app and the worker do not read it), at least 32 characters, shared by every instance, and not identity-api's |
| `RATE_LIMIT_IPV6_PREFIX` | `64` | IPv6 clients are counted per network of this length |
| `TRUSTED_PROXIES` | empty | CIDRs of the reverse proxies whose `X-Forwarded-For` is believed (comma separated); empty means the TCP peer is the client. `prod` refuses a network wider than a `/8` (IPv6: `/7`) |
| `REFRESH_TOKEN_TTL_DAYS` / `REFRESH_FAMILY_MAX_DAYS` | `7` / `30` | a refresh token lives 7 days and never outlives its family |
| `REFRESH_REUSE_GRACE_SECONDS` | `10` | a refresh token reused within this many seconds is a concurrent request (`409`), not theft; `0` revokes on any reuse |
| `INVITE_TOKEN_TTL_MINUTES` / `RESET_TOKEN_TTL_MINUTES` | `1440` / `60` | how long an invite link and a password-reset link work (5 minutes to 14 days / 1 day) |
| `EMAIL_VERIFICATION_TTL_MINUTES` | `1440` | how long a verification link works (5 minutes to 7 days) |
| `SIGNUP_MIN_RESPONSE_MS` | `500` | sign-up answers no sooner than this after the request arrived (0 to 5000), see [Signup](#signup-and-email-verification); keep it above the slowest usual sign-up |
| `EMAIL_BACKEND` | `console` | `console` (sends nothing, logs the link in dev only) or `smtp` |
| `EMAIL_FROM` | `Shazlo <no-reply@shazlo.store>` | the sender of every email |
| `SMTP_HOST` / `SMTP_PORT` | unset / `587` | required with `smtp` |
| `SMTP_USER` / `SMTP_PASSWORD` | unset | set both or neither; the password is a secret with no default; refused with `SMTP_SECURITY=none` (they would travel in clear text) |
| `SMTP_SECURITY` | `starttls` | `none` (local Mailpit only), `starttls` or `ssl` |
| `EMAIL_SEND_ATTEMPTS` | `3` | tries before an email is given up |
| `PORTAL_BASE_URL` | `http://localhost:5174` | the vendor portal: links in emails point here |
| `CLOUDINARY_CLOUD_NAME` / `CLOUDINARY_API_KEY` / `CLOUDINARY_API_SECRET` | unset | set all three or none; the secret has no default and is never logged or returned. Without them the asset endpoints answer `503 uploads_not_configured` and the rest of the service works |
| `CLOUDINARY_ROOT_FOLDER` | `shazlo` | every file lives under `<root>/vendors/<vendor id>/...`; give each environment its own root (lower-case letters, digits, `-`, `_`, `/`) |
| `CLOUDINARY_UPLOAD_PRESET` | unset | an upload preset (made in Cloudinary) that is signed into every upload, so the provider enforces its own size and format limits as a second layer |
| `OUTBOX_EVENTS_ENABLED` | `true` | write the central-app event when an admin approves something. Turn it off only for local work: approvals then write no event and the log says so. It cannot be off while `CENTRAL_PUBLISHING_ENABLED` is on |
| `CENTRAL_PUBLISHING_ENABLED` | `false` | publish outbox events to the central app (ADR 0003); needs the next three |
| `CENTRAL_API_URL` / `CENTRAL_SIGNING_KEY_ID` / `CENTRAL_SIGNING_SECRET` | unset | the central app's base URL (https outside dev), the id it knows our secret by, and the secret (at least 32 characters, never logged; `prod` refuses the development and test secrets written in the repository; see the key-rotation runbook). Every request carries a `v2=` HMAC over the timestamp, method, path, query and body, made by `shazlo_security.signing` ([contract](../../docs/adr/0003-contract/README.md#2-transport-and-signing)). The central app must accept `v2=` before this version is deployed |
| `UPLOAD_MAX_BYTES` | `10485760` | largest image accepted (10 MiB; at most 100 MiB) |
| `IMPORT_MAX_BYTES` / `IMPORT_MAX_ROWS` | `2097152` / `1000` | the largest bulk-import file (2 MiB; at most 20 MiB) and the most data rows (at most 5000) |
| `CORE_API_URL` / `CORE_SIGNING_KEY_ID` / `CORE_SIGNING_SECRET` | unset | commands to Core (`services/core_client.py`): all three or none, same rules as the `CENTRAL_*` ones (https outside dev). The order actions use them; unset, they answer `503` |
| `RECONCILE_ENABLED` / `RECONCILE_AT` | `true` / `03:00` | the worker's nightly reconciliation with the central app, and its time of day (UTC, `HH:MM`) |
| `RECONCILE_MAX_PENDING` | `1000` | the nightly reconciliation stops adding events, and `resync` waits, while more than this many events wait in the outbox (1 to 1,000,000) |

`ENV=prod` refuses the `console` backend (it sends nothing), `SMTP_SECURITY=none` and an `http://` portal address.

identity-api is on port 8001 and vendor-api on 8002, so both can run side by side. In docker-compose (`--profile vendor`) vendor-api uses Redis database 1; see the root README, Local development. Their cookie names and Redis key prefixes differ (ADR 0010).

## Tokens and keys

vendor-api signs **its own** tokens with **its own** RS256 key, never identity-api's, so a vendor token can never pass as an admin token and the reverse (ADR 0009). The key ring, issuer and JWKS come from [`packages/py-security`](../../packages/py-security/README.md); the verifier from [`packages/py-auth`](../../packages/py-auth/README.md). vendor-api only configures them (`core/security.py`, `services/tokens.py`).

- A token has `iss` (this service's `JWT_ISSUER`), `sub` (the vendor user), `aud` `vendor-api`, `vendor_id`, `roles` (exactly one of `owner` or `staff`), `session_version` (the user's at issue time; [Sessions](#sessions)), `iat`, `exp` (15 minutes), `jti`, and the `kid` in the header. No email or name goes into it.
- `VendorTokens.verify` accepts only RS256, checks `iss`, `aud` and `exp` (30 seconds of leeway) and requires `sub`, `vendor_id` (a UUID), `roles`, `jti` and `kid`. It returns `VendorClaims(user_id, vendor_id, role, jti, expires_at, session_version)`. A missing `session_version` counts as 0; one that is not a plain integer is refused. Whether it is still the user's current version is checked against the database, in `current_vendor_user`.
- `GET /.well-known/jwks.json` serves the public keys with `Cache-Control: max-age=600`, built from public keys only.
- `python -m vendor_api.cli generate-key [--dir DIR] [--kid KID]` writes a new private key (mode `0600`, never overwriting) and prints the settings to use it.
- Keys are RSA 2048-bit or larger. A key that is only published may be configured as a public PEM. Rotation follows [the runbook](../../docs/runbooks/jwt-key-rotation.md), which covers both services.

## Signup and email verification

| Endpoint | Notes |
|---|---|
| `POST /v1/auth/signup` | `{brand_name, contact_name, email, phone, password, terms_accepted, price_rule_accepted, sells, city, website_or_instagram?, store_details?, proposed_commission_bps?, product_type?, price_min_paise?, price_max_paise?}` (both prices or neither). Creates the vendor (`pending`), a status event, the owner (`active`, email not verified), its store details and any proposed commission in **one transaction**, and emails a verification link. Always `202` with the same body. `422` for a weak password (`weak_password`, same policy as identity-api), terms not accepted (`terms_not_accepted`), the price rule not accepted (`price_rule_not_accepted`) or invalid fields. A body over 256 KiB is `413 content_too_large`. |
| `POST /v1/auth/verify-email` | `{token, password}`, the password being the one chosen at sign-up. Sets `email_verified_at`; `204`. An unknown, used or expired token and a wrong password are one generic `400 invalid_token`; a wrong password does not spend the token. |
| `POST /v1/auth/resend-verification` | `{email}`. Always `202` with one body. Sends a new link only for an existing, active, unverified user; the new token ends the older ones. |

- **No account enumeration.** An email that is already registered (in any letter case, vendor or staff) gets exactly the same `202` and body as a new one, but receives an "you already have an account" email instead of a verification email, and nothing is created. The password is hashed before the lookup in both cases, and the `202` waits until `SIGNUP_MIN_RESPONSE_MS` after the request arrived (holding no database connection), because saving a new account takes longer than finding an old one. That hides the difference while a sign-up takes less than the wait; a server so busy that it takes longer can show it again. Forgot-password and resend-verification look the address up only after their `202` has gone out, in a background task with its own database session; a failure there is logged ("email not prepared", without the address), not answered. Two signups racing for one email are caught by the unique constraint and answered the same way.
- **Store details at sign-up.** `sells`, `city` and `website_or_instagram` become the brand section, and `contact_name`, `phone` and `email` the contact section (left unsaved when the phone is not an Indian mobile number, so the brand fills it in). `store_details.{delivery,returns,payment,payout,business}` are the bodies of `PUT /v1/vendor/store-details/{section}`, with the same rules and messages (locations under `store_details.<section>`), except that a payout needs no `current_password` and sends no "payout changed" email.
- **Tokens:** 256-bit random, sent only in the email (in the link fragment, see Email). Only the SHA-256 is stored in `auth_tokens`. A token works once within 24 hours: the `UPDATE ... RETURNING` that spends it is what stops two requests from both using it. Money is integer paise, sent as a JSON integer: a string, a float or a boolean for an amount (signup, brand page, variant price and MRP) is a `422`, never read as a number.
- **Verifying takes the emailed link and the sign-up password.** Anyone can sign up with someone else's address. That person gets the email but does not know the password, so opening the link cannot activate the stranger's account. Every try costs one password verification and counts against a limit per user. Someone who forgot the password uses forgot-password, which verifies the email too.
- **Whoever takes an unverified account over does not inherit what was typed into it.** A reset by an owner whose email was never verified empties the store details saved at sign-up (brand, contact, delivery, returns, payment, payout, business) in the same transaction, each with a `saved` audit event whose `detail` is `{"cleared": "email_not_verified_before_reset"}`. They are `missing` again, so the owner enters their own payout, with the password. The vendor's name, contact name, phone and a proposed commission stay (the seller login may not change them); an admin reviews those with the application. Accepting an invite clears nothing.
- **The owner cannot sign in until the email is verified.** Login answers `401 invalid_credentials` until then, exactly as for a wrong password; signup alone grants nothing. Verifying does not approve the vendor: an admin does that (Phase 3), and the vendor stays `pending` until then.
- **Slugs** come from the brand name (accents folded, ASCII letters and digits, hyphens), with `-2`, `-3`, ... on collision. A name with no Latin letters becomes `vendor`, `vendor-2`, ...
- **Input the database would refuse is refused first.** Emails must be a plain address (no display name, quotes, commas or spaces), the phone fits the 32-character column, and free-text fields refuse control characters (NUL included) and lone surrogates. Otherwise such input would reach the INSERT only for unregistered emails and fail there with a `500`, telling them apart from registered ones. As a backstop, a database error during signup still answers `202` and sends nothing.
- **Rate limits:** see [Rate limits](#rate-limits).
- Validation errors name the field and the rule, never the value that was sent.

## Sessions

Vendor sessions work like admin sessions (ADR 0009): a 15-minute access token (the vendor token from "Tokens and keys") and an opaque refresh token in an `HttpOnly` cookie, rotated on every use, with a token family in Redis that ends on reuse.

| Endpoint | Notes |
|---|---|
| `POST /v1/auth/login` | `{email, password}` returns `{access_token, token_type, expires_in, user, vendor}` and sets the refresh cookie. `401 invalid_credentials` for an unknown email, a wrong password, a user who has no password yet, a disabled user and an unverified email alike (each costs one password verification). Unverified is not a separate answer: anyone can sign up with another person's address and a password they chose, and a `403` (signup created the account) against a `401` (the address was already registered, so signup created nothing) would reveal which addresses have accounts. A `rejected` or `suspended` vendor is `403 vendor_not_allowed`. A `pending` vendor can sign in: it must be able to edit and submit. Rehashes when the Argon2 cost changed; sets `last_login_at` |
| `POST /v1/auth/refresh` | Reads the cookie, rotates it, returns the same body as login. A token that was already used ends its whole family (`401`, cookie cleared); one used within the grace window is `409 refresh_conflict` and revokes nothing. A suspended or rejected vendor, a disabled user or an unverified email cannot refresh: the family ends. With Redis down the token cannot be checked: `503 service_unavailable`, and the cookie is kept. Needs an allowed `Origin` (or `Referer`), like logout |
| `POST /v1/auth/logout` | Ends the cookie's family and clears the cookie: `204`. With Redis down the family cannot be ended (it expires on its own, so a copy of the token still works until then): `503 service_unavailable`, and the cookie is cleared all the same |
| `POST /v1/auth/change-password` | Bearer token plus `{current_password, new_password}`. Same policy as signup. Ends **every** session of the user, the access tokens issued before included, and starts a new one |
| `GET /v1/vendor/me` | The user, their role and a vendor summary (id, name, slug, status). No hashes or tokens |

- **Cookie and Redis keys do not overlap with identity-api's**, because both services run on one parent domain and share a Redis: the cookie is `__Host-vendor_refresh` (identity-api: `__Host-identity_refresh`), `HttpOnly`, `Secure` and `SameSite` from settings; the Redis keys start with `vendor:` (identity-api: `identity:`); only SHA-256 hashes are stored. A test puts both stores on one Redis and checks neither touches the other's sessions.
- **A session ended stays ended, whatever Redis does:** each refresh family carries the user's `vendor_users.session_version` of when it started, and refresh refuses any other. Disabling, enabling again, changing and resetting a password move it on. The access token carries it too (the `session_version` claim), and `current_vendor_user` refuses any other, so those changes end the access tokens issued before at once. A token without the claim counts as version 0. Logout does not move it: an access token lives out its 15 minutes. Families from before migration `0018` count as version 0, like existing users, so the deploy signs nobody out.
- **Dependencies** (`api/deps.py`): `current_vendor_user` verifies the token, then reads the user and the vendor **from the database on every request**: the user must be active with a verified email, the token's `vendor_id` must be the user's vendor, its `session_version` the user's current one, and the vendor must be `pending` or `approved`. So disabling a user or suspending a vendor takes effect at once, not when the 15-minute token expires, and a role change applies immediately. `require_vendor_role(VendorUserRole.OWNER)` lets only the listed roles through (`403 forbidden`).
- **Ending sessions when a vendor's status changes**: `AuthService.end_sessions_of_vendor(db, vendor_id)` ends every session of every user of that vendor. Phase 3 calls it when an admin suspends or rejects a vendor. Refreshing is refused for those statuses anyway; the hook also stops a vendor that is approved again from getting its old sessions back. `end_sessions_of_user` does the same for one user (call it when a user is disabled).

## Admin API (identity-api tokens)

vendor-api keeps two route groups (ADR 0009) and they never accept each other's tokens:

| Group | Accepts | How |
|---|---|---|
| `/v1/vendor/*`, `/v1/auth/*` | **only** vendor-api's own tokens | its own key ring (see Tokens and keys) |
| `/v1/admin/*` | **only** identity-api tokens | `packages/py-auth`: `TokenVerifier(issuer=IDENTITY_ISSUER, audience="vendor-api")` fed by identity-api's JWKS |

- **`GET /v1/admin/me`** returns the admin's id and roles **from the token**. It was the first admin endpoint and is a check that the token works. The group requires the `vendor_reviewer` role (`super_admin` always passes); anything else is `403`, no token or a bad one `401`.
- **The reviewer is the token's, never the client's.** A handler takes `admin: Reviewer` (`api/admin.py`) and uses `admin.id`, the token's `sub`. Admin request bodies derive from `AdminRequest`, which forbids unknown fields, so a `reviewer_id` in a body is a `422`; one in the query or a header is never read. A test proves it.
- **identity-api being down does not stop vendor-api.** The `JwksClient` is created once at startup and fetches nothing until the first admin token. Keys are cached for 10 minutes, refetched at most once a minute, and the last good keys stay in use during an outage; an unknown `kid` cannot turn an outage into a request per token. Before the first successful fetch an admin request is `401`, not `500`.
- **`/ready` does not report identity-api.** Readiness means "this service can do its own work": Postgres and Redis. Vendors keep signing in while identity-api is down, and only the admin group degrades (stale keys keep working for a while). Reporting it would take vendor-api out of rotation for a dependency most of its traffic does not use.
- A vendor token on `/v1/admin/*` is `401` (its key is not in identity-api's JWKS), and an identity-api token on `/v1/vendor/*` is `401`; tests cover both, including a token signed with vendor-api's key that claims `super_admin`.

## Vendor data isolation

A vendor cannot read, change or learn about another vendor's data, and another vendor's object looks like it does not exist: **404, never 403**. The rule is easy to forget on one endpoint, so it is built into helpers and enforced by tests.

**Adding a vendor-scoped endpoint**
1. Put the route under `/v1/vendor` (an `APIRouter` in `vendor_api/api/`, prefix `/vendor/...`) and depend on the caller: `scope: Scope` (`api/deps.py`) gives `scope.vendor_id`, `scope.user_id` and `scope.role` from the verified token **and the database**; or `owner: Owner`/`require_vendor_role(...)` when only some roles may call it. Never read a vendor id from the path, query or body. Request bodies forbid unknown fields, so a `vendor_id` sent by the client is a 422.
2. Query through `db/scoped.py`: `scoped_select(Model, scope.vendor_id)` for lists and `get_owned_or_404(db, Model, object_id, scope.vendor_id, NOT_FOUND)` for one object. The id and the vendor are one condition, so another vendor's id is the same 404 as an id that does not exist. `scoped_select` raises `TypeError` for a model without `vendor_id`.
3. A new table of vendor data needs a `vendor_id` with a foreign key leading to `vendors` and an index starting with it. A table only ever reached through a parent that has one goes in `SCOPED_THROUGH_PARENT` in `tests/test_isolation_structure.py`, with the parent. A table with no vendor data at all (such as `app_deployment_markers`) goes in `PLATFORM_TABLES` in the same file, with the reason.
4. Test it with the `tenants` fixture (`tests/conftest.py`): vendors A and B, each with an owner, a staff member and an invited user, their tokens and an admin token. Add the endpoint to `ACTIONS` in `tests/test_isolation.py`, or write a test beside it: act as A on B's ids and expect the same 404 as for an unknown id, with B's data unchanged.

**What fails CI if it is forgotten**: `tests/test_isolation_structure.py` fails when a table of vendor data has no `vendor_id`, no foreign key to `vendors`, or no index on it, and when a route under `/v1/vendor` does not depend on `current_vendor_user`. It finds routers by walking `vendor_api/api`, so a new module is checked without anyone adding it to a list, and its last tests feed it bad samples to show it does fail.

**What is covered today**: `/v1/vendor/me`, the staff list, disable and enable, and resend-invite: each vendor's lists hold only its own rows; B's user ids (the owner, a staff member, an invited user) and random ids are the same 404 (identical bodies), in both directions, with B's rows unchanged afterwards; a staff member gets the same 403 for their own, another vendor's and unknown ids; an invite always lands in the caller's vendor; a token whose vendor is not the user's vendor is refused; admin and vendor tokens are not interchangeable.

## Brand profile (vendor side)

A vendor edits a draft, submits it, and reads what was approved. Any active user of the vendor (owner or staff) can do all four; a `pending` vendor can too (it must be able to submit), a `rejected` or `suspended` one gets `403 vendor_not_allowed`. The vendor always comes from the token, never from the request.

| Endpoint | What it does |
| --- | --- |
| `GET /v1/vendor/brand-profile` | The draft to edit, with `in_review_version` (the version now in review, if any). If there is no draft (never started, or the last one was submitted) one is **created from the latest version**, or from the signup details (name, the city the brand ships from as `based_in`, and the price range, 0 to 0 when none was given) for a new vendor. Repeated reads return the same draft |
| `PUT /v1/vendor/brand-profile` | **Replaces** the draft's content, so a field left out is cleared (except the prices, which stay as they are). `based_in` is up to 120 characters and is not sent to the central app. Same limits as the published contract (ADR 0003): name 1 to 120, tagline 160, about 4000, `https` website (a domain name with no user name, password, port or IP address), Instagram handle (a leading `@` is dropped), up to 20 unique categories of 1 to 80 characters, price range in paise. `logo_asset_id` / `banner_asset_id` must be the vendor's own **ready** `brand_logo` / `brand_banner` assets; another vendor's id and a missing id give the same `422 invalid_asset`. Never touches the published version |
| `POST /v1/vendor/brand-profile/submit` | Sends the draft for review: it becomes `pending_review` (frozen from then on) and a pending `review` plus its `submitted` audit event (actor: the vendor user) are written in one transaction. `409 nothing_to_submit` without a draft, or when the draft matches the live page (unless the last version sent was turned down), `422 profile_incomplete` without a category when the store details do not say who the brand sells for either (a draft with none takes them from `sells`), `422 invalid_asset` if an image was deleted since saving, `409 review_pending` if a version is already in review |
| `GET /v1/vendor/brand-profile/published` | The version shoppers see: the last one an admin approved. `404 no_published_profile` until there is one |

**Editing while a version is in review** (decided here): the submitted version is frozen, so editing never changes it. The next `PUT` (or `GET`) opens a **new draft** (next version number, copied from the version in review) and the vendor can keep working; submitting it waits for the first review to be decided (`409 review_pending`). There is no withdraw: the database does not allow a submitted version to go back to `draft`, and a reviewer decides soon enough. A reviewer decides it through the review endpoints (see "Review queue" below), and on approval the version becomes the published one.

Every write first locks the vendor's row, so two tabs saving, or a save racing a submit, are handled one after the other for that vendor only.

### What happened to what I submitted

Every brand page version carries the review of **that version** (`review`: `status`, `reason`, `decided_at`, `submitted_at`; `null` while it is an unsubmitted draft), so a vendor sees why a version was rejected. `GET /v1/vendor/submissions` lists all of the vendor's reviews in one call, newest submission first; a product's review names it (`product_id`) and says whether it was already live when that version was sent (`was_live`).

| Query | Meaning |
| --- | --- |
| `status` | `pending`, `approved`, `rejected`, `withdrawn` or `all` (the default) |
| `subject` | `brand_profile` or `product` |
| `limit`, `offset` | Paging (1 to 100, default 25). The answer has `total` |

Each item has `subject`, `id` (the brand page's or the product's), `sku` and `title` (products only), `version`, `status`, `reason`, `submitted_at` and `decided_at`. It never contains the reviewer: who decided is private to the admins. It is scoped to the caller's vendor like every vendor query, and any active user of a `pending` vendor can read it (a `rejected` or `suspended` vendor gets `403 vendor_not_allowed`, as on every vendor endpoint).

## Products (vendor side)

A vendor's catalog. Any active user of the vendor (owner or staff) can do everything here; another vendor's product is `404 product_not_found`, the same as an id that does not exist. The vendor comes from the token, never the request.

| Endpoint | What it does |
| --- | --- |
| `POST /v1/vendor/products` | Creates a `draft` product with revision 1 as its editable (`working`) revision. Body: the content below (only `title` is required) and an optional `sku` (identity, cannot change later; the server makes one, `P-XXXXXXXX`, when it is left out). `409 sku_taken` if the vendor already uses the SKU (case ignored; archived products keep theirs) or a variant SKU is used by another product of the vendor. `409 payout_required` until the owner has saved the payout details (the bulk import too, in every mode); products that already exist can still be edited |
| `GET /v1/vendor/products` | Paged list, most recently changed first: `limit` (1 to 100, default 25), `offset`, `status`, `category` (case ignored), `q` (part of the SKU or title), `gender`, `in_stock` (`true`: some stock; `false`: every size at 0; products with no sizes match neither) and `sort` (`updated_desc`, `price_asc`, `price_desc`, both with unpriced products last, `stock_asc`). Returns `{items, total, limit, offset}`. Archived products show only with `status=archived`. Each item has, from the latest revision, its title, category, gender, main colour, price and MRP (of the first priced size on offer), stock over the sizes on offer, front (or first) photo and `working_state` (`editing`, `in_review`, `rejected`, `withdrawn` or null), and `has_pending_changes` |
| `GET /v1/vendor/products/{id}` | `live` (the approved revision, what shoppers see; null until approved) and `working` (the revision being edited, in review, or the last rejected one, with its review and the admin's reason) |
| `PUT /v1/vendor/products/{id}` | **Replaces** the content of the editable revision (a field or list left out is cleared). **Never changes `live`**: editing an approved product creates a new pending revision (next version number) and the status stays `approved`; further edits change that same revision. A rejected product gets a new revision and goes back to `draft`. `409 product_in_review` while a version is in review, `409 product_archived`, `409 version_conflict` |
| `POST /v1/vendor/products/{id}/submit` | Sends the editable revision for review (it is frozen from then on) and writes a pending review plus its `submitted` audit event in one transaction; a never-approved product becomes `pending_review`. `422 product_incomplete` listing everything missing (below), `409 nothing_to_submit` when nothing is being edited |
| `DELETE /v1/vendor/products/{id}` | A product that was **never submitted** is deleted for good (SKU free again). One that was ever submitted is **archived**: history and SKU kept, an approved one goes off sale, its `version` is raised and a `product.unpublished` event is written (see "Writing events: what stops being shown"). `409 product_in_review` while in review; deleting an archived product again is a no-op |

**Content** (limits from the published contract, ADR 0003): `title` (200), `description` (4000), `category` (100), `subcategory`, `gender` (`women`, `men`, `unisex`; `category`, `gender` and prices may be empty on a draft), `main_colour` and up to 2 `other_colours` (a name of at most 32 characters or a hex code; listed names are stored in the portal's spelling), `fabric` (80), `weight_grams` (> 0), `returnable` and `return_window_days` (0 to 30, required when returnable; ignored otherwise), up to 100 `variants` and 13 `images`. A product body is limited to 256 KB.
- **Variants** are `{sku, size, color, price_paise, mrp_paise, is_active, stock}` (`stock` 0 to 1,000,000, default 0; it is part of the revision, so changing it on a live product needs review). Without a `sku` the product's variant of that size and colour is meant, or a new code `<product sku>-<size>` is made (`-OS` for One size), which stays with the variant for as long as a revision lists it (a variant that only an unsent draft had, and that the draft drops, is removed; added back, it is a new one). The **SKU is the variant's identity**: listing the same SKU (any letter case) in a later edit is the same variant, so the central app keeps updating one `variant_id`. Its size and colour cannot change (`422 variant_identity_changed`; use a new SKU). SKUs are unique per vendor across all products; two variants of one product cannot share size and colour.
- **Images** are `{asset_id, alt_text, angle}` in display order. `angle` is `front`, `back`, `detail` or `worn` (one each), `extra` (up to 4; the default) or `tryon` (up to 5). Photos saved before slots existed read back as `extra` and may stay even if there are more than 4. Each one comes back with its `position` (from 1), and a `PUT` with the list in a new order reorders them (on an approved product, in the working revision only). Each must be the vendor's own **ready `product_image`** asset; another vendor's id and a missing id give the same `422 invalid_asset`. An image can be used once per product.

**Version**: the product's `version` is raised by every change (create is 1; each save, submit, approval, rejection and archive adds one). A `PUT` may send the `version` it is based on: if the product changed since, nothing is saved (`409 version_conflict`). A `PUT` without one is applied as it comes.

**Submitting** needs, each reported in `error.details` as `{loc: [key], msg}`: `gender`, `category`, `main_colour`, `fabric`, `description`, `photos` (front, back, detail, worn), `tryon_photos` (5), `variants` (an active size), `price_paise` (on every active size) and `store_details` (finished). The database also refuses to submit a revision without category, gender and prices (migration 0020).

**Editing while a version is in review** (decided here): the submitted revision is frozen by the database and a product has room for one pending revision, so the product cannot be edited until the review is decided (`409 product_in_review`). There is no withdraw.

Every write first locks the product row, so two requests on one product run one after the other.

## Events for the central app (`services/central_events.py`)

Pure builders turn the rows of an approved page, product or vendor status into the contract's full-state events (ADR 0003, [`docs/adr/0003-contract/`](../../docs/adr/0003-contract/README.md)): `brand_profile_published` / `brand_profile_unpublished`, `product_published` / `product_unpublished`, `vendor_status_changed`. Each returns a `BuiltEvent` whose fields are the outbox row's columns (`event_type`, `aggregate_type`, `aggregate_id`, `vendor_id`, `version`, `payload`) and whose `body()` is the exact bytes to sign and send.

- **Validated before it is returned** against the schemas in `docs/adr/0003-contract/schemas/` (read from there; the image sets `CONTRACT_DIR`). The schemas refuse unknown fields, so stock and vendor contact data cannot be added by accident; an invalid event raises `InvalidEvent` (a bug, not an event). A body over 256 KB raises `EventTooLarge`.
- **Full state, stable bytes.** Same rows, same `event_id` and time: same bytes. Variants are in the order the vendor created them; images by slot (front, back, detail, worn, extra, try-on; photos without a slot keep their order), at most 10 as the contract allows, so up to 3 try-on photos are not sent. Colours, slots and stock are not sent, and without an MRP the price is sent as the MRP. Prices are in integer paise, times UTC to the second. Empty optional fields are left out (the contract has no `null`).
- **Versions** are the caller's: a brand page uses the published profile's `version` (its aggregate id is the vendor id), a product its `Product.version`, a vendor the number of the status change (`vendor_status_version`: the vendor's creation counts as the first). An `unpublished` event needs a version above the last published one and is refused for something that was never published (`last_published_version=None`).
- `load_brand_snapshot` and `load_product_snapshot` read the rows; the builders never query.

## Image uploads (Cloudinary)

Images go **straight from the browser to Cloudinary** (ADR 0005): this service signs the upload and later checks what was stored, and never handles file bytes. Any active user of the vendor (owner or staff) can use both endpoints.

1. **`POST /v1/vendor/assets/sign`** with `{kind, content_type, size_bytes}` (`kind`: `brand_logo`, `brand_banner` or `product_image`; `content_type`: `image/jpeg`, `image/png` or `image/webp`). The service picks the file's name itself, `<root>/vendors/<vendor id>/<brand|products>/<random 128-bit>`, signs it, and records a `pending` asset. It answers `{asset_id, public_id, upload_url, fields, expires_at, max_bytes, allowed_content_types}`. Limited per user (`asset_sign`).
2. **The browser** POSTs `multipart/form-data` to `upload_url` with every entry of `fields` and the file as `file`. Nothing else: Cloudinary rejects parameters that were not signed.
3. **`POST /v1/vendor/assets`** with `{public_id}`. Cloudinary is asked (Admin API, with the secret) what it really stored; the asset becomes `ready` with the **real** format, size and dimensions, which the client cannot claim. Registering again returns the same asset. Limited per user (`asset_register`), counting only the calls that ask Cloudinary (not those for an image already registered): the Admin API quota is the whole account's.

What the signature fixes, so the browser cannot change it:
- **The folder and name.** `public_id` is signed, so a vendor can only upload to the one name it was given, inside its own folder. Registration only accepts a name this service issued to the calling vendor: another vendor's name and a name nobody issued are the same `404 asset_not_found`.
- **No overwriting.** `overwrite=false`, so a signature is good for one upload; it also expires (Cloudinary refuses timestamps older than an hour).
- **The format list.** `allowed_formats=jpg,jpeg,png,webp`, and `upload_preset` when `CLOUDINARY_UPLOAD_PRESET` is set.
- **The signature algorithm.** The API signs uploads with SHA-256. A Cloudinary product environment that restricts signatures to one algorithm must accept SHA-256.

Limits: the declared type and size are checked when signing (`422 validation_error` for a type that is not allowed, `422 image_too_large` over `UPLOAD_MAX_BYTES`), and **the real ones again when registering** (`422 image_too_large`, `422 unsupported_image_type`, `422 invalid_upload`). A file that breaks a rule is **deleted from Cloudinary** and its asset is marked `deleted` (it cannot be registered again; sign a new one). Errors: `409 upload_not_found` until the file has been uploaded (retry), `502 image_host_unavailable` if Cloudinary does not answer (the asset stays `pending`, retry), `503 image_host_busy` with `Retry-After` when Cloudinary says the account's hourly quota is spent (`420`; the asset stays `pending`, and the portal stops the photos still waiting), `503 uploads_not_configured` without credentials.

A `ready` asset of the right kind and vendor is what the brand profile and products accept as an image. Assets that were signed but never registered stay `pending`; a cleanup job for them (and for the files at Cloudinary) is not part of this issue.

## Bulk product import (`.xlsx` / `.csv`)

A vendor can create many products from one spreadsheet. Any active user of the vendor (owner or staff) can use it.

- **`GET /v1/vendor/products/import/template?format=xlsx|csv`** downloads a sample (`shazlo-products-template`): the columns, two example products and, in the Excel file, an instructions sheet.
- **`POST /v1/vendor/products/import?mode=import|validate|all_or_nothing`** takes the file **as the request body** (not a multipart form), with `Content-Type: text/csv` or the `.xlsx` type (`application/vnd.openxmlformats-officedocument.spreadsheetml.sheet`). The bytes decide the format (an `.xlsx` is a zip); the type only turns away things that are plainly something else (`415`). Limited per vendor (`bulk_import`). The whole file must arrive within 110 seconds (`408 upload_timeout`); no database connection is held while it does, and the user and vendor are checked again before anything is written. Imports of one vendor are saved one after the other, and at most two at a time per process; one that has waited a minute for its turn is `409 import_in_progress` and imported nothing.

**The sheet** has the requirements PDF's columns: `product_name`, `gender`, `product_type`, `main_colour`, `other_colours`, `selling_price`, `sizes_stock`, `description`, `material`, `mrp` (`other_colours` and `mrp` are optional). The first row names them (case, spaces, dashes and "(optional)" do not matter; unknown columns are ignored and listed). **One row is one product.** All its sizes and their stock are in one cell (`S:4, M:6, L:3, XL:0`); colours are any name or a hex code (up to 2 others, separated by commas); prices are in **rupees** (`1899`, `899.50`, no symbols or commas); gender and product type are read as sellers type them ("ladies", "kurta"). The server makes the product and size codes. A file with the old columns (one row per variant, `sku`) is `422 missing_columns` naming the new ones. **Photos cannot be imported**: imported products are `draft`s, and the vendor adds photos in the portal and submits them.

**The rules are the products API's.** Each row is finished through the same model as `POST /v1/vendor/products`. The messages are the portal's, shown as they are (`services/import_rules.py` mirrors `apps/vendor-portal/src/lib/catalog.ts` and `copy/catalog.ts`).

**The report.** The answer is always `200` with a report (file-level problems are `408`, `413`, `415` or `422`): `summary` (products, created, unchanged, valid, rejected, rows read, rows with errors), `products` (one per row: `title`, the made `sku`, `status`, `product_id`) and `errors`: every problem with its row number (as in the spreadsheet: the header is row 1), column, code and a plain reason. It caps extra details at 500 entries unless more rows each need a reason (`errors_truncated`). A row with any error makes nothing. A quoted value is cut short, and a formula cell's content is never echoed.

**Modes** (decided here):
- `import` (default): every product whose rows are all valid is created, the rest are reported. Products are created in one transaction, each inside a savepoint, so one that fails to save (a SKU taken a moment ago by another request) is reported as `sku_taken` and the others still import.
- `validate`: reads and checks everything, writes nothing (the products are `valid`). Use it to preview.
- `all_or_nothing`: creates nothing unless the whole file is valid (`committed: false` otherwise); if a product fails to save, everything is undone.

**Importing the same file again creates nothing new.** A product whose name the vendor already uses (case and spacing aside; archived products do not count) is `unchanged` and left as it is. Two rows with one name are `duplicate_product`. Imports of one vendor run one after the other (an advisory lock), so two at once cannot both make the same product.

**A hostile file.** Limits are checked before anything is parsed: the size (`IMPORT_MAX_BYTES`, enforced while the body streams in, so a body that does not declare its length is cut off), the rows (`IMPORT_MAX_ROWS`; blank rows count toward a scan limit of five times that, so a file of empty rows cannot keep the server busy), at most 40 columns, and 5000 characters per cell (and per row on average over the most rows a file may have). An `.xlsx` is a zip: it is refused if a part is packed with anything but the usual deflate, if it unpacks to more than 50 MiB (or one part to more than 16 MiB), has an entry that unpacks to over 100 times its size, has more than 200 parts, or contains macros, external links or embedded objects. The XML of a part that is read is counted first, since each cell and shared string costs the parser time: the file is refused, with what is too big, if it holds more cells than the rows the reader scans have columns (formatted empty cells included; at most 1024 in one row), more different texts than a full sheet, formatting beyond the 64,000 cell formats Excel allows, a number format longer than Excel's 255 characters or more than 5,000 of them. No attribute may be longer than the 8,192 cell ranges a conditional format can have, and all of them together and any single tag are limited too. A part that declares a DTD is refused, and `defusedxml` parses the rest, so XML entity tricks are refused. The parts that are not read (pictures, more sheets) are never unpacked; those read besides the sheet and its strings may be at most 12 MiB together, and one part cannot be two things at once. Only the cells of the first worksheet, the shared strings and which formats are dates are read: `openpyxl` turns the cells into values, but its workbook loader is not used, because protection passwords, fonts, named styles, defined names, other sheets and what a formula says could each be made to keep it busy for minutes. With the default limits the slowest file found takes a little over two seconds of processor time. **Formulas** (a cell that holds a formula) and **text that a spreadsheet would run as one** (starting with `=`, `+`, `-`, `@`, a tab or a carriage return) are rejected, so such text can never be stored and come back out in an export opened in a spreadsheet. (In a number column a leading `-` is a sign, and gets the "use an amount in rupees" message.)

## Review queue (reviewers)

What vendors have submitted, and exactly what changed. Part of the admin group: identity-api tokens only, role `vendor_reviewer` (or `super_admin`), enforced once for the whole `/v1/admin` router. A vendor token, no token and a token for another audience are `401`; an admin without the role is `403 forbidden`. Reviewers see **every vendor's** submissions (nothing is scoped to a vendor). The two `GET`s only read; deciding is below.

| Endpoint | What it does |
| --- | --- |
| `GET /v1/admin/queue` | **Everything waiting, in one list**: pending product reviews, pending brand-page reviews and pending vendor applications (a `UNION ALL`, so filtering, sorting and paging run in the database). Paged (`limit` 1 to 100, default 50, `offset` 0 to 100000) with a `total` of what matches the filters. Filters: `kind` (`product`, `brand_page` or `application`), `vendor` (a vendor id), `q` (at most 200 characters; the title, the detail or the vendor name, ignoring case, `%` and `_` taken literally), `submitted` (`today` under 24 hours, `24h` 24 to 48 hours, `older` 48 hours or more), `resubmissions=true`. `sort`: `oldest` (the default) or `newest`; the same time is ordered by id, so paging never repeats or skips an item while nothing changes. Each item: `id` (the review's, or the vendor's for an application), `kind`, `subject_id`, `title`, `detail`, `vendor {id, name}`, `submitted_at`, `change` (`new`, `edit` or `application`), `resubmission` (earlier rejections of the same subject) and `thumbnail_url`. `counts` by kind and `vendors` (everyone with something waiting) describe the whole queue and ignore the filters. A bad filter is `422` |
| `GET /v1/admin/reviews` | The queue, paged (`limit` 1 to 100, default 25, `offset`) with a `total`. Filters: `status` (`pending` by default, `approved`, `rejected`, `withdrawn` or `all`), `subject` (`brand_profile` or `product`), `vendor_id`. **Pending reviews come oldest first** (the one that has waited longest is on top); the others newest first. Each item: the review, the vendor (id, name, slug, status), who submitted it (id and email) and when, the version under review with its title (the brand name, or the product's title with its SKU and `product_id`), and, once decided, the reviewer, the time, the reason and its `reason_code` |
| `GET /v1/admin/reviews/{id}` | The same summary plus `content` (the version under review, in full), `base` (the version it is compared with), **`changes`**, `events` (the audit trail, oldest first) and `resubmission` (how many reviews of the same product, or of the vendor's brand page, were rejected before this one was submitted; `0` for a first submission). `404 review_not_found` for an unknown id |

**What the diff compares.** A review points at the exact version row a vendor submitted, and `base` is **the last version that went live before it**:
- a brand profile: the newest version with a `published_at` and a lower version number. A pending version 3 is compared with the published 2; if version 2 was rejected it is skipped (it never went live), so version 3 is compared with 1; an approved version is still shown against what it replaced;
- a product revision: the product's live revision if it is older, otherwise the newest older revision that was ever approved.

With no `base` (a first submission) every field that has a value is listed as added (`before` is `null`).

**`changes` lists exactly the fields that differ**, never one that is the same, in a stable order. Each entry is `{field, before, after}`:
- brand profile fields: `brand_name`, `tagline`, `about`, `logo`, `banner` (the asset id and its URL), `website_url`, `instagram_handle`, `categories` (a list that differs in content or order), `price_min_paise`, `price_max_paise`, `based_in`;
- product fields: `title`, `description`, `category`, `subcategory`, `gender`, `fabric`, `weight_grams`, `returnable`, `return_window_days`; then **variants** by SKU (a whole variant added or removed is `variants[<sku>]` with `null` on one side; a variant that changed is one entry per changed field, `variants[<sku>].price_paise`), then **images** by position (`images[<position>]`, the asset and caption on each side; the same picture with the same caption is not a change, and a changed URL for the same asset is not either).
- `null` and an empty list count as the same "nothing"; empty text is not nothing; `false` and `0` are values.

### Deciding a review

| Endpoint | What it does |
| --- | --- |
| `POST /v1/admin/reviews/{id}/approve` | Body `{"version": N}`. Approves a pending review (below). The answer is the review as it now stands (the same as `GET /v1/admin/reviews/{id}`), with the new audit event |
| `POST /v1/admin/reviews/{id}/reject` | Body `{"version": N, "reason": "...", "reason_code": "photos"}`. **A reason is required**: a missing, empty or whitespace-only one is `422` (it is trimmed, at most 2000 characters), and the database refuses a rejection without one too. `reason_code` is optional: one of `photos`, `try_on_photos`, `price`, `category`, `prohibited`, `description`, `brand_images`, `contact_details` or `other` (anything else is `422`). The vendor sees both, on `GET /v1/vendor/submissions`, the product's revision and the brand profile's review |

**The reviewer is the token, never the request.** The reviewer recorded on the review and on the audit event is the verified token's `sub`. Bodies refuse unknown fields (a `reviewer_id` in a body is `422`); one in the query or a header is never read.

**`version` is what the reviewer looked at** (`content.version` in `GET /v1/admin/reviews/{id}`). A submitted version never changes, so this is how "the submission changed since you opened it" is caught: any difference is `409 stale_review`.

**Approving** is one transaction: the review is decided, the thing reviewed moves along, one audit event is written and the hooks run (below). If anything fails, none of it happened.
- A **brand profile version**: the published version becomes `superseded`, then the reviewed one becomes `published` (two updates in this order: the database allows one published version per vendor and checks it per statement).
- A **product revision** becomes the product's live revision and the pending slot is emptied; the product is `approved`. Its `version` (what the central app uses to drop stale events) is raised when the live content *changes*, so the first time a product goes live it stays at 1 and each later approval adds 1.

**Rejecting.** A brand profile version becomes `rejected`. A product that never went live becomes `rejected`; a product that is live **stays `approved` and keeps its live revision**. The rejected revision stays in the pending slot, so the vendor sees the reason and edits a new revision.

**What is refused (`409`)**, always with nothing changed:
- `review_already_decided`: someone decided it first. A double click, or two reviewers on one review, cannot decide twice, so **every decision has exactly one audit event**.
- `stale_review`: `version` is not the version under review; the version or product is no longer waiting for a decision (a profile version that is not `pending_review`, a product that was archived or whose pending slot moved on); or, for an **approval**, a newer version of the profile is already live (approving would put an older page over it; rejecting it is still fine).
`404 review_not_found` for an unknown id. All decisions of one vendor are serialised (its row is locked), so two reviewers cannot interleave the two updates of an approval; a reconciliation or resync of that vendor takes its turn too.

**The audit trail.** Each decision writes one `review_events` row: who (`actor_type` `admin` and the token's id), what (`approved` or `rejected`), when, the `reason`, and `detail`, a JSON object saying what changed: the thing reviewed before and after. For a brand profile: the version, its state before and after, the published version before and the one it superseded. For a product: the product, its SKU, the revision, and its status, `product_version` and live revision before and after. Events are append-only (a trigger refuses any change), and a submission has no `detail`.

**Hooks.** `app.state.review_decisions.add_hook(hook)` registers `async def hook(db, decision)`. It runs **inside the decision's transaction**, after the changes and the audit event and before the commit, with the `Decision` that was made (the review, the action, the reviewer, `detail`, and the profile, the one it superseded, or the product and revision). A hook that raises undoes the whole decision. Hooks also run for rejections (`decision.action`). The outbox writer (see "Writing events", below) is registered at app start.

## Vendor accounts (admins)

Approve, reject or suspend a vendor. Part of the admin group: identity-api tokens only, role `vendor_reviewer` (or `super_admin`), enforced once for the whole `/v1/admin` router; the admin who acts is always the token's `sub`, never the request (a `reviewer_id` in a body is `422`, one in the query or a header is never read).

| Endpoint | What it does |
| --- | --- |
| `GET /v1/admin/vendors` | Vendors, paged (`limit` 1 to 100, `offset`, a `total`). Filters: `status` (`pending` by default; `applied` and `under_review` split it; `approved`, `rejected`, `suspended` or `all`), `q` (part of the name, slug, email, contact name or phone; `%` and `_` are plain text), `city` and `commission`. `sort` is `name`, `newest` or `products`; without it **pending applications come oldest first** and the others newest first. Each row also has `city`, `sells`, `live_products` (0 unless approved), `info_requested_at` and `owner_email_verified` (whether the owner proved the login email; null for a vendor without an owner); the page has `counts` by tab and every `cities` value |
| `GET /v1/admin/vendors/{id}` | One vendor with its status history (`events`, oldest first; the first is the vendor signing up), `commission_events`, `brand_live`, the automatic `checks` (no other vendor uses the email or phone; GST number format) and `terms_accepted_at`. `404 vendor_not_found` |
| `GET /v1/admin/vendors/{id}/products` | Its products, paged (`limit` 1 to 100): waiting for review first, then the rest; unsubmitted drafts and archived ones left out |
| `POST /v1/admin/vendors/{id}/request-info` | Body `{"message": "..."}`, pending vendors only: emails the question and records a `pending` to `pending` event; the vendor is then `under_review` |
| `POST /v1/admin/vendors/{id}/approve` | Body `{"reason": "..."}`, the reason optional (for example why a rejection was overturned). With `commission_bps` (and `agreement_ref`, kept in the commission audit) the rate is agreed in the same transaction. `expected_status` (`pending` or `suspended`) refuses with `409` if it changed meanwhile. `owner_email`, if sent, must be the sign-up email: an approval never changes it. A **pending** vendor that gave an Instagram or website (at sign-up or in its store details) also needs `own_work_confirmed: true`, the reviewer's word that it shows their own work (`422` on that field otherwise); it is kept on the status event |
| `POST /v1/admin/vendors/{id}/reject` | Body `{"reason": "..."}`. **A reason is required** (missing, empty or whitespace-only is `422`; trimmed; at most 2000 characters) and the vendor is told it |
| `POST /v1/admin/vendors/{id}/suspend` | Same body and rules as reject |

**The transitions** (anything else is `409 invalid_status_transition`, naming the current status; nothing is changed, written or sent):

| Action | From | To |
| --- | --- | --- |
| approve | `pending`, `rejected`, `suspended` | `approved` |
| reject | `pending` | `rejected` |
| suspend | `approved` | `suspended` |

A pending vendor is an application: approved or rejected. An approved vendor that must stop is **suspended** (not rejected), and approving it again reinstates it. A rejected vendor can be approved on appeal. A vendor already in the target status is a `409` too, so a double click is refused instead of writing a second audit event.

**An applicant's email comes first.** A `pending` or `rejected` vendor whose owner signed up and has not verified the login email is not approved: `409 owner_email_unverified` (the address may be somebody else's; a rejected owner can still use the link, or ask for a new one). An owner who was invited (accepting the invite proves the address) or no owner at all (a vendor brought over from before) does not stop an approval, and neither does bringing back a suspended vendor, which was approved before.

**One change is one transaction**: the vendor's `status`, `status_reason`, `status_changed_at` and `status_changed_by` (the admin's id), **one `vendor_status_events` row** (from, to, `admin`, the admin's id, the reason) and the end of the vendor's sessions. All decisions on one vendor are serialised (its row is locked, in a mode that lets a seller's own request finish, so the two cannot deadlock). The answer is the vendor with its history.

**Sessions.** Rejecting and suspending **end every session of every user of the vendor at once**, so a suspended vendor cannot refresh or sign in right after the change:
- the refresh tokens are revoked (`AuthService.end_sessions_of_vendor`, the hook from the auth work), **before the commit** (if Redis is down the change is rolled back instead of being saved with every session alive) and **again after it** (for a login that read the old status and finished in between; a failure there is only logged, because the change is committed and refreshing is refused for the new status anyway);
- access tokens already issued stop working immediately: `current_vendor_user` reads the vendor from the database on every request (`403 vendor_not_allowed`);
- sign-in is `403 vendor_not_allowed`, refresh is `401`;
- **approving an applicant ends nothing**, and a reinstated vendor does *not* get its old sessions back: approving a rejected or suspended vendor ends whatever is left (the second revocation above may have failed) before its commit, so with Redis down nobody is approved.

**The email.** After the commit (so nothing is sent for a change that was rolled back) the vendor's contact address gets `vendor_approved`, `vendor_rejected` or `vendor_suspended`. A request for more information sends `vendor_info_requested` with the question. Rejection and suspension include the reason (escaped in the HTML part, never in a subject or header) and say to contact support if it looks like a mistake.

## Store details, commission and size charts (#265)

What the Build 2 seller portal (`apps/vendor-portal`, spec [docs/ui-plan/vendor-requirements-and-phone-ux.md](../../docs/ui-plan/vendor-requirements-and-phone-ux.md)) needs beyond the catalog. Its first mock contract used `/api/v1/...` paths; here everything follows this service's conventions (`/v1`, the error envelope, 422 `details` with `loc`).

**Store details** (`/v1/vendor/store-details`): the sign-up topics a brand keeps up to date, one row per vendor (`store_details`), saved one section at a time with `PUT .../{section}`. Every response is the whole picture: each topic (null until saved), `missing` (required topics not saved, in page order: brand, contact, delivery, returns, pay_on_delivery, payout) and `complete`. Pending vendors fill them in too.
- Each request model fixes the shape and refuses unknown fields; the rules a seller can break come back as `422 validation_error` with one `details` entry per field and a message for the seller (`loc: ["body", "pickup_address", "pin"]`). Messages never repeat what was sent.
- Values are normalised: a 10-digit phone, lower-case email, PIN without spaces, upper-case IFSC and GSTIN. "No returns" (window 0) stores no condition or refund time; delivering to all of India stores no places; places are kept once each.
- Text people type refuses NUL, control and format characters (bidirectional overrides, zero-width spaces, BOM) and lone surrogates (`VisibleText` in `core/validation.py`): Postgres cannot store some, and the others make a name read differently to a reviewer. Zero-width (non-)joiners stay allowed for Indic scripts.
- **Payouts** (owner only): a bank account (holder, 9 to 18 digits, IFSC) or a UPI ID. The number is sealed with AES-256-GCM (`services/payout_cipher.py`), bound to the vendor and the field, so a sealed value copied to another row does not open. The API only ever shows the bank's name, the last four digits and the IFSC, or a masked UPI ID (`ka•••@okhdfcbank`), to the vendor and to reviewers alike.
- **Changing the payout** needs the owner's `current_password` in the body (#381), so a stolen access token alone cannot redirect the money: a wrong one is `400 invalid_current_password` and changes nothing; it is checked only for a payout that passes its own rules (a refused one is a 422 whatever the password), so a right password always ends in a change and an email; wrong ones count against `change_password`'s limit (shared, so splitting guesses between the two endpoints gains nothing; fail closed by default). Each change emails the vendor's address (`vendors.email`, which no vendor user can change) the new destination, masked like the answer (`payout_changed` template); the password is never stored, audited or echoed.
- Payout keys: `PAYOUT_ENCRYPTION_KEYS` (JSON `{kid: base64 of 32 bytes}`) and `PAYOUT_ENCRYPTION_KID`, required by the seller app in prod (the admin app reads payout details masked and never holds them); `python -m vendor_api.cli generate-payout-key` prints a new entry. To rotate, add the new key, point the kid at it, and keep the old key while values sealed with it remain (`store_details.payout_key_id` says which key sealed each). Outside prod an unset key is a random one per process.
- A well-formed IFSC of a bank the directory does not list is accepted, with `bank_name: null`.
- Every save is audited in `vendor_change_events` (append-only by trigger): who changed which section. The payout's row holds only the masked parts; contact details are not copied.
- Reviewers read a vendor's details, masked the same way, at `GET /v1/admin/vendors/{id}/store-details`.
- Nothing here is published to the central app.

**IFSC lookup** (`GET /v1/public/ifsc/{code}`, no token, 60 per minute per IP): the bank from the code's first four letters, from a bundled list of bank codes (`services/ifsc_directory.py`); nothing is fetched from anywhere. `branch` is always null (RBI's full list is not bundled). `422 ifsc_format` for a code that is not an IFSC, `404 ifsc_unknown` for an unlisted bank.

**Commission** (`commissions`, one row per vendor; no row is `not_set`; there is no default rate). Rates are whole basis points. **What a rate may be is not in the code** (#351): the one row of `commission_rules` holds the highest rate (`max_bps`, above 0 and at most 4000, the cap of ADR 0003's `vendor.commission_changed`) and its precision (`step_bps`: 1, 10 or 100, so two, one or no decimals of a percent; `max_bps` a multiple of it). Migration `0025` seeds 40% with two decimals, what the code allowed before. Business sets them (payouts are made in the payment provider's dashboard; the rate here is shown and published): as the owner of the tables, `python -m vendor_api.cli set-commission-rules --max-percent 35 --decimals 1`, or `UPDATE commission_rules SET max_bps = 3500, step_bps = 10` in SQL (a trigger dates either). The apps only read them, once per request.
- Every new rate is checked against the rules: a proposal (also at sign-up), an approval and a rate set by a reviewer (also when approving an application). A rate above `max_bps` is `422` (detail type `rate_range`), one with more decimals than allowed `422` (`rate_precision`), on the rate's field, with a message built from the rules ("Enter a commission from 0% to 40%, with up to 2 decimals."). Above 4000 (the publishing contract's cap), the request models refuse a rate before the rules run. A proposal made before the rules changed and now outside them cannot be approved (`422` on `proposed_bps`): send it back or set a rate.
- A stored rate the rules no longer allow is still read, shown and in force; only new rates are checked. The database keeps its own guard on the contract: `commissions` takes no rate above 4000, whatever the rules say.
- Every commission answer (`GET`/`POST` of both apps, and `commission` in the admin vendor list and detail) carries `rules: {max_bps, step_bps}`, so the screens' hints, checks and parsing follow them. Sign-up asks before any account exists: `GET /v1/public/commission-rules` (no token, 60 per minute per IP, `Cache-Control: public, max-age=300`) answers the same `{max_bps, step_bps}`.
- The owner proposes (`POST /v1/vendor/commission/proposal {"rate_bps": 1000}`, 10 per hour per vendor) from any state. An agreed rate stays in force until a new one is approved; proposing the agreed rate is a 422.
- Reviewers `approve` (the body names the `proposed_bps` they saw: a different waiting proposal is `409 commission_changed`), `send-back` (a note of 10 to 600 characters the brand sees) or `set` a rate directly (optional note). `409 no_proposal` when nothing waits; `409 vendor_not_eligible` for a rejected application. The admin is the token's subject. The row is locked for the change, and the change and its audit row commit together.
- `GET /v1/admin/vendors?commission=proposed` lists the rates to review; every vendor in the list and the detail carries its `commission`.
- A rate that is approved or set is sent to the central app as `vendor.commission_changed` once the vendor is approved (ADR 0003; the central app has not agreed the event yet, #179).

**Size charts** (`/v1/vendor/size-charts/{group}`; groups `bottoms`, `tops`, `dresses`, `jackets`, anything else is 404). Centimetres above 0 and up to 300 with one decimal, by size (letter sizes and One size; bottoms also 26 to 40) and the group's own measurements. A saved size comes back with every measurement of its group (null when blank); blank sizes are dropped; an empty chart without a photo deletes it. The photo is one of the brand's own ready `size_chart` images (sign the upload with kind `size_chart`), held by a composite foreign key, never a URL from the request. Unknown sizes are reported at `measurements`, never echoed. Reviewers read a brand's **current** chart (read only, on the admin app) at `GET /v1/admin/vendors/{id}/size-charts/{group}`: it is not a copy taken when a product was sent for review, so it may have changed since.

## Team, invites and password reset

Three cases end with "someone gets an email and sets a password": an owner inviting a staff member, a user who forgot their password, and (Phase 8) the owner of a vendor migrated from MongoDB. All use the same one-time token: 256-bit, only its SHA-256 stored, single use, and a newer token for the same purpose ends the older ones.

| Endpoint | Notes |
|---|---|
| `POST /v1/vendor/users` | **Owner only.** `{email}` invites a staff member: a **pending invite** (`staff_invites`, not a user) and an emailed link (24 hours). The `vendor_users` row is created only when the invite is accepted, so an invite **does not reserve the address**: the invitee can still sign up or reset a password on their own, and a stale invite blocks nobody. An address already used **anywhere** (any vendor, any role, a vendor's own address) gets the same `202`, body and list entry, and no email, so the endpoint cannot be used to find out who is registered; such an invite cannot be accepted later (generic `400 invalid_token`). The one exception is an address of **your own** vendor's user, which adds no entry (you already see them). Inviting an address again renews its link, and re-enables a disabled invite. The email's subject is fixed text, and the brand name in its body has control and format characters (bidirectional overrides, zero-width spaces) and words that look like a URL, a host name, an IP address or an email address removed. Limited per vendor, and per inbox within it |
| `GET /v1/vendor/users` | **Owner only.** The vendor's users **and pending invites** (id, email, role, status, last login, created), oldest first. A pending invite is `staff`, `invited`, and looks the same whether or not its address is registered. No hashes |
| `PATCH /v1/vendor/users/{id}` | **Owner only.** `{"disabled": true}` disables a staff user and **ends their sessions at once** (and their unused links); `false` enables: back to `active`, or to `invited` for a user who never set a password. The `{id}` may be a pending invite's: disabling kills its link, enabling lists it as `invited` again (it needs a resend). An owner cannot disable themselves (`409 cannot_disable_self`) and a vendor always keeps its owner (`409 owner_cannot_be_disabled`) |
| `POST /v1/vendor/users/{id}/resend-invite` | **Owner only.** A new invite for a pending invite or a user who has not set a password yet (`409 not_invited` otherwise); the older link stops working. Always `204`, even when the address is registered (then no email is sent) |
| `POST /v1/auth/forgot-password` | `{email}`. Always `202` with one body. Sends a reset link (1 hour) only to an existing **active** user; an invited user uses their invite, a disabled one cannot sign in. Limited per IP and per address as typed |
| `POST /v1/auth/set-password` | `{token, password}`. Accepts an invite or a reset token. Same password policy as signup, used exactly as typed. For a staff invite it **creates the user** (active, with this password) and deletes the invite; for an owner invited by the CLI it activates the existing `invited` user. **Marks the email verified** (the link proved it), spends the token (and every other unused link of the user) and **ends all of the user's sessions**. It does not sign anyone in. A token that is unknown, used or expired, or that belongs to a user who may not use it, is one generic `400 invalid_token`. A weak password is `422` and the link stays usable. A reset by an owner whose email was never verified also empties the store details (see [Signup](#signup-and-email-verification)) |

- **Another vendor's user is a `404`**, never a `403`: the owner's vendor id is part of every lookup, so the response does not reveal that the id exists (see the isolation issue, #86).
- **Changing the password ends an unused reset link** in the same transaction, so a link someone else asked for does not outlive the owner's answer to it.
- **Reset ends sessions** by the database: `vendor_users.session_version` moves on in the same transaction (see Sessions). Redis is also cleared before and after the commit; if it fails before, nothing is saved, and if it fails after, the request answers an error although the password changed, and the old sessions are refused all the same.
- **`python -m vendor_api.cli invite-owner --vendor <slug or id> [--email ADDRESS] [--status STATUS]`** creates or re-invites a vendor's owner and sends the invite (used by the Phase 8 migration). The email defaults to the vendor's. A vendor with no owner gets an `invited` one; one whose owner is still `invited` gets a new link (and the address may be corrected); an owner who already set a password is left alone. `--status` sets the vendor's status too, with an audit event by the system. If sending fails the invite is saved: run it again to send a new one.

## Rate limits

Vendor auth is open to the internet, so every auth endpoint is limited, with the shared limiter from `packages/py-security` (ADR 0010): Redis fixed-window counters whose subjects (emails, IPs, families) are **HMAC-hashed**, so a Redis dump reveals no email or IP. Over a limit the answer is `429 rate_limited` with `Retry-After` (the seconds until the window resets, from the key's TTL) and `Cache-Control: no-store`; a rate-limited refresh keeps its cookie and its token.

Keys are `vendor:rl:<endpoint>:<scope>:<hash>`: the prefix and the `RATE_LIMIT_HMAC_KEY` are vendor-api's own, so counters never mix with identity-api's. The client IP is the TCP peer, or, when the peer is in `TRUSTED_PROXIES`, the first address from the right of `X-Forwarded-For` that is not a trusted proxy (so a client cannot choose its own IP by sending the header). Start uvicorn with `--no-proxy-headers`, as the image and the commands here do: by default it rewrites the client address from `X-Forwarded-For` itself for a loopback peer (or any peer in `FORWARDED_ALLOW_IPS`), before this rule applies. The flag also makes uvicorn ignore `X-Forwarded-Proto`, so the request scheme is that of the connection from the proxy. Cookie `Secure` and the links the service sends come from settings, not from it.

| Endpoint | Counted per | Default |
|---|---|---|
| `login` | IP; email + IP (failures: cleared by a success); email from any IP (skipped for an email + IP pair that logged in within 30 days) | 20 per minute; 5 per 15 minutes; 50 per hour |
| `signup` | IP; email | 10 per hour; 3 per hour |
| `resend_verification` | IP; email | 10 per hour; 3 per hour |
| `verify_email` | IP; user the link is for (or the token itself, when it is not a working one) | 20 per minute; 5 per 15 minutes |
| `refresh` | IP; session (refresh family) | 60 per minute; 20 per minute |
| `change_password` | user (wrong current passwords, at change-password and at a payout change together; cleared once it verifies) | 5 per 15 minutes |
| `forgot_password` | IP; email | 10 per hour; 3 per hour |
| `set_password` | IP | 20 per 15 minutes |
| `staff_invite` (invite and resend-invite) | vendor + invited inbox; vendor | 3 per hour; 20 per hour |
| `asset_sign` (upload signatures) | user | 600 per hour |
| `asset_register` (registering an upload, when it asks Cloudinary's Admin API) | user | 2400 per hour |
| `bulk_import` (product import and its validation runs) | vendor | 10 per hour |
| `product_write` (create, edit, submit, delete; `RATE_LIMIT_PRODUCT_WRITE_VENDOR`) | user | 300 per minute |
| `store_write` (store details and size charts; `RATE_LIMIT_STORE_WRITE_VENDOR`) | user | 60 per minute |
| `order_write` (confirm, cancel, ship an order; `RATE_LIMIT_ORDER_WRITE_VENDOR`) | user | 120 per minute |
| `ifsc_lookup` (public) | IP | 60 per minute |
| `commission_rules` (public) | IP | 60 per minute |
| `commission_proposal` | vendor | 10 per hour |

- **Nobody can lock a vendor out.** The checks run in order and stop at the first one that refuses, so a request the per-IP or per-pair counter already refuses never reaches the per-email counter: one attacking IP adds at most 5 per 15 minutes to it. And an email + IP pair that logged in successfully in the last 30 days skips the per-email counter, so a vendor on their usual network gets in even while someone guesses from elsewhere. Saves (`product_write`, `store_write`) and order actions (`order_write`) are counted before the token's user is looked up, so they are counted per user: the old token of a disabled staff member uses up nobody else's allowance. The count starts anew when the user's `session_version` moves on, so a token ended by a password change does not use up its own user's allowance either.
- **Signup and resend are limited on the address as typed**, whether or not it is registered, so the limit looks the same either way and reveals nothing. Per address matters because those endpoints send email (verification, or "you already have an account"): without it they would mail-bomb an inbox. Invites are limited per inbox for the same reason (a `+tag`, and the dots in a Gmail address, do not make a new one), within one vendor, so no vendor can use up another's.
- **When Redis is down** the endpoints in `RATE_LIMIT_FAIL_CLOSED` answer `503 rate_limiter_unavailable`: the ones that check a password (`login`, `verify_email`, `change_password`, which also guards a payout change) so guessing stays limited, and the ones that send email (`signup`, `resend_verification`, `forgot_password`, `staff_invite`) so an outage cannot be used to flood an inbox. The others skip the limit and log a warning (fail open): `asset_sign` and `asset_register` together (an upload signed during an outage can still be registered; add both to `RATE_LIMIT_FAIL_CLOSED` to guard the image host's quota instead) and `bulk_import` (add it to enforce its limit during an outage), `product_write` and `store_write` (an outage must not stop a seller from saving; Redis also counts as down for them when it has not answered within half a second), `refresh` (signed-in vendors keep working; refreshing needs Redis anyway), and `set_password` (it needs a 256-bit token, which cannot be guessed at any rate).
- **Check the image host's quota before deploying.** One user may sign 600 uploads an hour (about 6 GB at the default `UPLOAD_MAX_BYTES`), and each one registered costs a call to Cloudinary's Admin API, whose hourly quota is shared by the whole account. Cloudinary's [Admin API overview](https://cloudinary.com/documentation/admin_api_overview) gives 500 an hour on the free plan, which one seller's full hour of uploads would pass, and 2000 or more on paid plans. Past the quota Cloudinary answers `420` and no seller's upload can be registered until it resets (`503 image_host_busy`, above). The per-user limits do not protect the shared quota on such a plan: set `RATE_LIMIT_ASSET_REGISTER_USER` under it, or move to a larger plan. Check the storage quota too.
- **No product save is lost to a limit.** The portal holds a save refused with `429` for `Retry-After` and sends it again, so keep the `product_write` window short.
- **Behind a proxy**, set `TRUSTED_PROXIES`. Without it every client looks like the proxy and shares one set of per-IP counters.

## Email

Signup verification, staff invites and password reset send email (issue #80). The code depends on a small interface (`EmailSender.send(to, template, context)`) and the provider is a setting: switching from Mailpit to a real provider changes `EMAIL_BACKEND` and `SMTP_*`, not code. Plain SMTP works with SES, Postmark, Resend and most others.

- **Templates** (`services/email/templates.py`, plain text and HTML): `verify_email`, `staff_invite`, `password_reset` and `account_exists`, and the three that tell a vendor its account status changed (`vendor_approved`, `vendor_rejected`, `vendor_suspended`; the last two carry the admin's reason, never in the subject). The first four state how long the link lasts. The one-time token goes in the link's **fragment** (`https://<portal>/verify-email#token=...`), which browsers never send to a server, so it stays out of access logs and `Referer` headers. The portal reads it from `location.hash`. Paths: `/verify-email`, `/accept-invite`, `/reset-password`, `/login`.
- **Sending** is `EmailService.send_in_background(background_tasks, to, template, context)`, used through the `Emails` dependency (`api/deps.py`). It runs after the response, tries `EMAIL_SEND_ATTEMPTS` times with a doubling pause, then logs and drops the email. A broken mail server never fails or slows a request.
- **Logs** carry the template name and the kind of error, never the token, the recipient or the provider's reply. Only `ENV=dev` with the console backend prints a link (and the recipient), so a developer can click it.
- **Locally**, `docker compose up -d` runs Mailpit. See every email at <http://localhost:8025>. To see one: `python -m vendor_api.cli send-test-email [--to ADDRESS] [--template verify_email|staff_invite|password_reset|account_exists|vendor_approved|vendor_rejected|vendor_suspended|payout_changed]` (`ENV=dev` only; the token is made up).

## Database

Async SQLAlchemy 2 with `asyncpg` for the app; Alembic runs on a sync engine (psycopg 3). Migration `0001` is an empty baseline; `0002` adds the vendor and vendor-user tables; `0003` adds assets and brand profiles; `0004` adds products; `0005` adds reviews; `0006` freezes submitted content and decided reviews (triggers), requires a pending revision for a product in review, and indexes the review foreign keys; `0007` adds `detail` to `review_events`; `0008` adds the `outbox_events` table; `0009` adds its `claim_token`; `0010` adds the `outbox_event_log` table; `0011` adds store details, per-brand commission and size charts; `0012` gives each app its own database role and `0017` and `0018` narrow what those roles may do; `0013` adds the category of a rejection's reason; `0014` adds a marker per app, so a setting that differs between them is caught; `0015` adds the indexes behind the admins' summary; `0016` moves pending staff invites to their own table; `0019` adds the store details given at sign-up and the brand page's newer fields; `0020` adds colours, stock and photo slots to products and lets a draft be unfinished; `0021` pins `search_path` on the older functions and makes an edit of a draft's variants or photos and its submit wait for each other, and refuses variants or photos for a revision it cannot find; `0022` lets the outbox hold commission events, lets the worker read commissions and records when each rate was agreed (`commissions.agreed_at`); `0023` adds the read copy of Core's orders, its event inbox and the events app's role; `0024` lets the web apps read those orders (the admin app without the customer's details) and adds `vendor_order_actions`, the append-only record of who asked Core to do what; `0025` adds `vendor_status_events.own_work_confirmed`, the reviewer's tick on an approval; `0026` adds `commission_rules` (the highest commission rate and its precision, #351; the web apps may only read it), and `commissions` keeps its 0 to 4000 checks.

| Table | Notes |
|---|---|
| `vendors` | A company. UUID `id`; `name`; `slug` (unique, `^[a-z0-9]+(-[a-z0-9]+)*$`); `email` (unique, stored trimmed and lower-cased, enforced by a check constraint); `phone`, `contact_name`, `product_type`, `website_or_instagram`; declared price range in **integer paise** (`price_min_paise` >= 0, `price_max_paise` >= min); `status` (`pending` by default, `approved`, `rejected`, `suspended`) with `status_reason`, `status_changed_at` and `status_changed_by` (an identity-api admin id, no foreign key: another database) |
| `vendor_status_events` | **Append-only** audit of every status change: vendor, `from_status` (NULL when the vendor is created), `to_status`, `actor_type` (`admin`, `system`, `vendor`), `actor_id` (required unless the actor is the system), `reason`, `own_work_confirmed` (true on an approval the reviewer ticked "own work" for, else NULL). Triggers refuse UPDATE, DELETE and TRUNCATE, and a vendor with events cannot be deleted |
| `vendor_users` | A person who signs in for a vendor. `email` unique across all vendors (trimmed, lower-cased); `password_hash` is NULL until an invite is accepted (only `invited` or `disabled` users may lack one); `role` (`owner`, `staff`; **at most one owner per vendor**, by a partial unique index); `status` (`invited`, `active`, `disabled`); `email_verified_at`, `terms_accepted_at`, `last_login_at` |
| `staff_invites` | A staff invite not yet accepted (#378). `(vendor_id, email)` is unique but **`email` is not unique across vendors**, and nothing is checked against `vendor_users` when one is written, so an invite reserves nothing. `token_hash` (unique, SHA-256 hex; the token is never stored), `expires_at`, `disabled_at` (a disabled invite's link is replaced by an unknown hash). Deleted when accepted. Migration `0016` moved the existing `invited` (and disabled, never-accepted) staff rows here; its downgrade puts them back, except an address that has been registered since or one that two vendors invited (the older invite wins) |
| `auth_tokens` | One-time tokens for email verification, invites and password reset. `purpose` (`verify_email`, `invite`, `reset_password`), `token_hash` (unique, must be a 64-character lower-case hex SHA-256), `expires_at`, `used_at`. **The token itself is never stored.** Deleting the user deletes their tokens |
| `assets` | An uploaded image; the file lives at the provider (Cloudinary), this is its record. `kind` (`brand_logo`, `brand_banner`, `product_image`), `provider` (`cloudinary`), `public_id` (unique), `url` (**https only**), `format`, `bytes`, `width`, `height` (all required once `status` is `ready`), `status` (`pending`, `ready`, `deleted`), `created_by`. `(vendor_id, id)` is unique so other tables can reference an asset together with its vendor |
| `brand_profiles` | **One row per version** of a vendor's brand page (see below). Content with the published contract's limits (ADR 0003): `brand_name` (120), `tagline` (160), `about` (4000), `logo_asset_id`, `banner_asset_id`, `website_url` (https, and a valid RFC 3986 URI; the API also takes only a plain domain name as its host, as the contract does, and an older row that is not one is published without it), `instagram_handle` (`^[A-Za-z0-9._]{1,30}$`), `categories`, price range in paise; plus `version`, `state`, `submitted_at`, `published_at`, `updated_by` |
| `products` | A product's identity and where it stands. `sku` (unique per vendor **ignoring letter case**, max 64; two vendors may share one; stays reserved when archived), `status` (`draft`, `pending_review`, `approved`, `rejected`, `archived`), `version` (never goes down), `live_revision_id` and `pending_revision_id` |
| `product_revisions` | One version of the content (see below): `title` (200), `description` (4000), `category`, `subcategory` (100), `gender` (`women`, `men`, `unisex`), `fabric` (80), `weight_grams` (> 0), `returnable`, `return_window_days` (0 to 30, required when returnable), `version` (per product, increasing, immutable), `submitted_at`, `created_by` |
| `product_variants` | A variant's stable identity: `sku` (unique per vendor ignoring case), `size`, `color` (`''` = none; `(product, size, color)` unique). Its `id` is the contract's `variant_id`. No stock: the central app owns it |
| `product_revision_variants` | What a revision says about a variant: `price_paise` (> 0), `mrp_paise` (>= price), `is_active` |
| `product_images` | An ordered image of a revision: `position` 1 to 10 (unique per revision, so at most 10), `alt_text` (200), `asset_id` |
| `reviews` | An admin's review of one version of something a vendor submitted. `subject` (`brand_profile` or `product`) with exactly one of `brand_profile_id` / `product_revision_id`; `status` (`pending`, `approved`, `rejected`, `withdrawn`); `submitted_by`, `submitted_at`; `reviewer_id` (an identity-api admin id, no foreign key: another database), `decided_at`, `reason`, `reason_code` (the kind of problem, from a fixed list; a rejection's only) |
| `review_events` | **Append-only** audit trail of a review: `action` (`submitted`, `approved`, `rejected`, `withdrawn`, `reopened`), `actor_type` (`admin`, `system`, `vendor`), `actor_id` (required unless the actor is the system), `reason`, `detail` (JSON: what a decision changed, before and after; null for a submission). A trigger refuses UPDATE, DELETE and TRUNCATE, and a review with events cannot be deleted |
| `commissions` | A brand's commission (#265): `state` (`not_set`, `proposed`, `sent_back`, `agreed`), `agreed_bps` and `proposed_bps` (0 to 4000, the publishing contract's cap; what may be entered is narrower, see `commission_rules`), `note` (600), `agreed_at` (kept by a trigger). One row per vendor; no row is `not_set` |
| `commission_rules` | **One row** (a boolean key that can only be true, #351): `max_bps` (above 0, at most 4000, the publishing contract's cap) and `step_bps` (1, 10 or 100; `max_bps` a multiple of it), `updated_at` (set by a trigger on every change). Seeded with 4000 and 1 by `0025`; the seller and admin apps may only read it, the worker nothing. See **Commission** above |

Role, status and purpose values are plain text columns with check constraints, so adding a value is a migration of that constraint. Vendors and users are never deleted (foreign keys are `RESTRICT`): suspend or disable them instead.

### Brand profiles: draft and published versions

A vendor edits a brand page freely, but shoppers only ever see the version an admin approved. Each version is its own row with a `state`: a vendor edits the `draft`; submitting makes it `pending_review`; approving makes it the `published` one and the previous `published` row `superseded`; rejecting makes it `rejected`. Editing never touches what is live, and old versions stay as history.

Why rows, and not two columns or a JSON blob: the database enforces **at most one draft and one published profile per vendor** with partial unique indexes; every version has its own `version` number, which the central app uses to ignore stale events; and a profile points at its assets with real foreign keys.

- **`version` only increases per vendor and never changes**: a trigger refuses an insert that is not higher than every earlier version of that vendor, and any update of `version`. It takes a per-vendor advisory lock, so two concurrent inserts cannot both pass the check.
- **A profile can only use its own vendor's assets**: `logo_asset_id` and `banner_asset_id` are composite foreign keys `(vendor_id, asset_id)` to `assets (vendor_id, id)`, so the database refuses another vendor's file. An asset in use cannot be deleted; mark it `deleted` instead.
- **Approval is one transaction of two UPDATEs, in this order**: the old `published` row to `superseded`, then the approved row to `published` (the unique index is checked per statement, so publishing first fails).
- **Submitted means complete enough**: a draft may be empty, but anything `pending_review`, `published`, `superseded` or `rejected` needs at least one category and a `submitted_at`; `published_at` is set exactly for `published` and `superseded`. `categories` are trimmed, non-empty, at most 80 characters and unique (case-sensitive, like the contract).
- **A submitted version is history** (migration 0006): once a row leaves `draft`, a trigger refuses any change to its content (every column except `state`, `published_at` and `updated_at`, so a column added later is frozen too). `state` may only move `pending_review` to `published` or `rejected`, and `published` to `superseded`; nothing goes back to `draft`, so a withdrawn or rejected version stays as it was and the vendor edits a new draft row. `published_at` is set once. `vendor_id` never changes, not even on a draft.
- **Not constrained here**: how many versions may be `pending_review` at once, that a logo asset has kind `brand_logo`, and what state a withdrawn version is left in (it cannot be edited or go back to `draft`). These are Phase 3 rules for the service.

### Products: identity here, content in revisions

An approved product keeps its live content while a new revision is edited and reviewed ("editing an approved product creates a pending revision instead of changing the live one"). So the content is in `product_revisions`, and `products` points at two of them: `live_revision_id` (what shoppers see) and `pending_revision_id` (being edited or in review). Both are composite foreign keys that include the product id, so a product cannot point at another product's revision.

- **Lifecycle**: a new product is `draft` with revision 1 as pending; submitting makes it `pending_review`; approving makes it `approved` with that revision live and nothing pending. Editing an approved product adds a revision as pending while the status stays `approved`; `submitted_at` NULL means "being edited", set means "in review". `approved` needs a live revision, and a product that was never approved (`draft`, `pending_review`, `rejected`) has none.
- **Variants are split in two**: `product_variants` is the identity (SKU, size, colour), stable across revisions so the central app can update the same `variant_id`, and `product_revision_variants` holds what may differ per revision (price, MRP, offered or not). The alternative, copying variants into every revision, would make "SKU unique per vendor" impossible: the live and the pending revision both contain the SKU.
- **Images belong to a revision** and may reuse an asset across revisions. The asset must be the revision's vendor's: `(vendor_id, asset_id)` is a composite foreign key to `assets (vendor_id, id)`, and `(revision_id, vendor_id)` ties the image's vendor to its revision.
- **Submitting needs something to review**: a trigger refuses a `submitted_at` on a revision without at least one active variant and one image. Insert a revision as a draft, add those, then submit.
- **Two version rules**: a revision's `version` increases per product and never changes (the trigger from brand profiles); `products.version` is the aggregate version the central app uses to drop stale events: the service raises it whenever the live product changes, and the database never lets it go down.
- **A submitted revision is frozen** (migration 0006): once `submitted_at` is set, triggers refuse any UPDATE or DELETE of the revision (clearing `submitted_at` too) and any INSERT, UPDATE or DELETE of its `product_revision_variants` and `product_images`; the review and the live product point at it. The submitting UPDATE itself is allowed. Editing again means a new revision. A never-submitted draft revision can still be edited or deleted (its variants and images cascade). A revision's `product_id` and `vendor_id` never change. The child triggers lock the revision row (`FOR SHARE`), so a change racing a submit is either seen by the submit check or refused.
- **A product in review has a revision in review**: `status = 'pending_review'` needs `pending_revision_id` (`ck_products_pending_review_has_pending`).
- **Not constrained here**: that an image asset has kind `product_image`, and the other status transitions. Those are Phase 3 rules for the service.

### The outbox (events for the central app)

`outbox_events` is the transactional outbox of [ADR 0003](../../docs/adr/0003-central-app-publishing-contract.md): an event is written in the same transaction as what it announces, so an approval and its event are saved together or not at all. The table is described here; "Writing events" below says who writes it, and "The publisher worker" below says how it is sent.

- **One event per aggregate version**: `UNIQUE (aggregate_type, aggregate_id, version)`. `id` is the `event_id` the central app de-duplicates on, `payload` the whole event body (the full state of the aggregate), exactly as it will be signed and sent.
- **Whose it is**: `vendor_id` (a foreign key, indexed) is on every event, because every event is about one vendor's page, product or account; a vendor with events cannot be deleted. The aggregate of a `vendor.*` event is the vendor itself (`aggregate_id = vendor_id`).
- **Rules in the database**: `aggregate_type` (`brand_profile`, `product`, `vendor`, `commission`) and `event_type` (the six of the contract) are checked, and an event must be about its own kind of aggregate (`vendor.status_changed` only for a vendor); `version >= 1`; `payload` is a JSON object of at most 256 KB; `last_error` is at most 1000 characters (a reason, not a copy of the response); a `dead` event has a reason; `sent_at` is set exactly when `sent`, and `locked_at` exactly when `sending`.
- **Content never changes** (migration 0008's trigger, extended by 0009): everything except the delivery state (`status`, `attempts`, `next_attempt_at`, `locked_at`, `claim_token`, `last_error`, `sent_at`) is frozen, `sent` is final, and the status moves along the worker's path only: `pending` to `sending` (a claim), `sending` to `pending` (a retry or the sweeper), `sent` or `dead`, and `dead` back to `pending` (an admin's retry). Rows are deleted by the retention job 30 days after they were sent, except the latest row of each aggregate (see "Writing events: what stops being shown"), so `DELETE` is allowed.
- **Indexes**: `ix_outbox_events_due` (a partial index on `next_attempt_at` for `pending` rows) serves the worker's claim, and `(status, created_at)` serves the admins' view of what is stuck and the retention scan. A test runs the claim exactly as the ADR writes it: it takes only due events and never two versions of one aggregate at once.

### Writing events: an approval and its event commit together

`OutboxWriter` (`services/outbox.py`) is the hook the review decisions run, registered in `create_app`. **On an approval** it builds the contract's event from the rows as they now stand and inserts one `outbox_events` row in the **same transaction** as the decision:

- an approved **brand profile version** writes `brand_profile.published` (aggregate: the vendor's page; version: the profile's own `version`); an approved **product revision** writes `product.published` (aggregate: the product; version: `Product.version`, which the decision raises when the live content changes, so the first time a product goes live is version 1 and each approved edit is the next number);
- a **rejection writes nothing**, and neither does approving content of a vendor that is **not approved yet**: it is published when the vendor is (see below);
- the payload is the builder's full state, validated against the contract before it is stored; the row's `id` is the event id, and its `created_at` is the decision's time (the event's `occurred_at`), so the sender can rebuild the exact envelope from the row;
- **if writing the event fails, the approval does not happen**: the hook raises and the decision service rolls everything back. `409 outbox_conflict` when an event for that version already exists (the unique key), and `409 cannot_publish` when the state cannot be turned into a valid event (for example an image that is not ready). Both say "Nothing was saved". Two approvals of one product therefore give versions in order, and no approval can exist without its event while `OUTBOX_EVENTS_ENABLED` is on.

`OUTBOX_EVENTS_ENABLED=false` is for local work without the central app: approvals then write no event, and the log says so at start and for every approval. Events queue in the outbox whether or not sending (`CENTRAL_PUBLISHING_ENABLED`) is configured, so nothing is lost while the central app is not ready.

### Writing events: what stops being shown

Three changes take things off the central app. Each writes its events **in the change's own transaction**, so the change and its events are saved together or not at all (a failure is `409 outbox_conflict` or `409 cannot_publish`, "Nothing was saved").

- **Archiving a live product** (`DELETE /v1/vendor/products/{id}` on an approved one) writes `product.unpublished` with reason `archived`. Its version is the product's, raised by the archive and kept above its last event. A product that never had an event (never published, or events were off) writes nothing. "Sent back to review" does not take a product off sale (the live revision stays live until a new one is approved), so it writes nothing.
- **Suspending a vendor** writes `vendor.status_changed` (version: the number of the change in the vendor's history) and then `brand_profile.unpublished` / `product.unpublished` with reason `vendor_suspended` for **every page or product whose latest event is a `published` one**. **Rejecting** does the same with reason `rejected_after_publish` (normally the vendor published nothing, so only the status event is written).
- **Approving or setting a commission rate** writes `vendor.commission_changed` (aggregate `commission`, its own versions) in the same transaction, for an approved vendor; the rate of one that is not approved goes out when the vendor is approved. The same rate again writes nothing unless the last event is `dead`. `resync` and the nightly reconciliation include it. The central app has not agreed the event yet (#179): until it accepts it, such events end `dead`.
- **Approving a vendor**, for the first time or again, writes `vendor.status_changed`, then a `published` event for its published page and each live product the central app does not show now: what a suspension or rejection hid, at the next version, and what a reviewer approved while the vendor was still pending, at its own. What was archived stays archived, and what no reviewer approved is not published. Each is rebuilt from the current database state. One that was hidden and cannot be built (for example an image that is not ready) refuses the reinstatement with `409 cannot_publish`; one that was never shown is logged and left out, and the nightly reconciliation tries it again.

What the central app currently shows is read from the outbox itself (the latest event of each aggregate), so the fan-out is **idempotent** and the publisher's 30-day cleanup always **keeps the latest row of every aggregate**, however old (otherwise archiving a product published long ago would find no event and send no withdrawal, and a suspension or reinstatement would miss the aggregates whose events had aged out): an aggregate that is already unpublished gets nothing. A fan-out runs in the one transaction, in chunks of 200 aggregates (loaded, built and flushed 200 at a time, so memory stays bounded; a vendor with thousands of products still commits or rolls back as one). Versions only go up: a new event is one past the aggregate's last event, and a product's `version` is raised to match, so its next approval continues from it. A brand page's events are numbered the same way: approving a profile writes the profile's own version, or one past the page's last event if a suspension or reinstatement already used it (all of these hold the vendor lock; a fan-out also locks the vendor's live products, in id order, before it reads their latest events, so an archive at the same moment is either seen or waits), so a profile drafted before a suspension is still approved, after it, at a version the central app has not seen.

### The publisher worker: delivering the outbox

`python -m vendor_api.worker` (the `vendor-worker` compose service, the same image as the API) delivers `outbox_events` to the central app: `POST {CENTRAL_API_URL}/internal/v1/events`, signed as [ADR 0003](../../docs/adr/0003-central-app-publishing-contract.md) section 2 says. It reads the same `CENTRAL_*` settings as the API. With `CENTRAL_PUBLISHING_ENABLED=false` it idles and says so in its log; events keep queueing. Several workers may run. The command also works on Windows (where the event loop has no signal handlers, Ctrl+C is caught with `signal.signal`). A bad setting stops it with one line naming the setting and the reason, never the value it was given (so a password in a rejected `DATABASE_URL` or `CENTRAL_API_URL` is not printed; the API's startup errors are the same).

- **Claim** (`services/publisher.py`, `CLAIM`): the ADR's query. Due rows become `sending` with `FOR UPDATE SKIP LOCKED` and a fresh `claim_token` each, up to 20 at a time, and a row is skipped while an earlier version of its aggregate is `pending` or `sending`: an aggregate's events go out **one at a time, in version order**, so a publish is never overtaken by its own withdrawal. A `dead` event does not block the newer ones. Nothing is held open while a request is out: the claim and each result are short transactions of their own.
- **The request**: the envelope is rebuilt from the row and serialised **once** (sorted keys, compact, UTF-8); those exact bytes are signed and sent. `Idempotency-Key` is the `event_id`. The only credential is the signature: the client keeps no cookies (a `Set-Cookie` is refused, never sent back), uses no proxy or `.netrc` credentials and never follows a redirect. Each step has a 10 second timeout and the whole request, answer included, a **30 second deadline** (a per-step timeout alone lets a slowly trickling answer run on for ever; it would outlive the sweeper's 2 minutes and stop the worker's whole batch); only the first 64 KB of an answer is read.
- **Results**:

  | Answer | What happens |
  | --- | --- |
  | `200` (accepted, duplicate or stale) | `sent` (`sent_at` set) |
  | `400`, `409`, `413`, `422` | `dead` at once; `last_error` holds `HTTP <status>` and the central app's error code |
  | `401` | **not the event's fault** (the key is wrong): the event goes back to `pending` after a minute and keeps its attempts. Five in a row **pause publishing** and log an error with `alert: true` ("check CENTRAL_SIGNING_KEY_ID and CENTRAL_SIGNING_SECRET"); every 5 minutes one event is tried, and any other answer ends the pause |
  | `408`, `429`, `5xx`, timeout, network error | retry with backoff |
  | anything else (`403`, `404`, `3xx`...) | retry with backoff: a misconfigured URL or key is fixed by a person, and the events survive until then |

- **Backoff** after the n-th failed attempt: 30 s, 2 min, 10 min, 1 h, 6 h, 12 h, 24 h, each plus or minus 20%. `Retry-After` (seconds or a date) is honoured when it is longer, up to 24 h. After the **8th failed attempt** the event is `dead` (about two days) and keeps its last error, so an admin can see why.
- **Upkeep** (every minute): the sweeper puts a row stuck in `sending` for more than 2 minutes back to `pending` (a worker crashed with it; the central app de-duplicates a second send). If it was the 8th attempt it is `dead` instead, so an event that crashes its worker is not tried forever. Rows `sent` more than 30 days ago are removed, except the latest row of each aggregate: the outbox writer reads it to know what the central app holds (whether a withdrawal is due, what a suspension hides, which version comes next), so it must outlive the 30 days.
- **Claim ownership**: a result (sent, retry, dead, a 401, a release) is written only while the row is `sending` **with the claim token this worker got**. If a request outlives the sweeper (a paused process, a slow database) and another worker claims the row, the late result is dropped with a warning ("no longer ours") and the second worker's claim stands; the central app de-duplicates its send.
- **Shutdown** (SIGTERM or SIGINT): requests in flight finish and are recorded; claims not yet started are given back unused. A row the sweeper took is not overwritten (see Claim ownership).

The log lines carry `event_id`, `event_type`, `version` and `attempt`, never the body or the secret.

### Reconciliation and resync: repairing the central app

Retries cannot repair a restored database, a `dead` event or a catalog published before the outbox existed. Both jobs below write the **current state** of an aggregate as a new event, at a version above everything already written for it (and, for the nightly reconciliation, above what the central app holds), so a repair is not mistaken for something stale (`services/reconciliation.py`).

**Nightly reconciliation** runs inside the worker at `RECONCILE_AT` (UTC, `03:00`; `RECONCILE_ENABLED=false` turns it off). For each aggregate type (vendor status, brand page, product) it reads the central app's `GET /internal/v1/versions` (signed, paged, 500 at a time) and compares:

| vendor-api says | the central app has | what is written |
| --- | --- | --- |
| published | nothing, an older version, or an unpublished one | a `published` event |
| published | the same version or a newer one, published | nothing (a newer one is left alone) |
| unpublished (withdrawn, archived, vendor suspended or rejected) | it published | an `unpublished` event |
| unpublished | nothing, or it unpublished | nothing |

"Published" means: a brand page when the vendor is approved and has a published profile; a product when its vendor is approved, it has a live revision and is not archived; a vendor when it is approved (a `pending` vendor is not reported). An aggregate with an event still `pending` or `sending` is skipped, since it is on its way. So **a second run writes nothing**: before the events are delivered they are in flight, and after, the central app is in step. If the central app cannot be asked, nothing is written and the run is tried again the next night. An aggregate it reports with a version outside 1 to 1,000,000,000 (a higher one is accepted when we sent an event that high ourselves), or a state other than `published` and `unpublished`, is left alone and logged with `alert: true`; the others are repaired. Only one worker reconciles at a time (a Postgres advisory lock).

**Pacing.** It works in chunks of 200 aggregates (a transaction each, a second apart) and stops while more than `RECONCILE_MAX_PENDING` (1000) events wait in the outbox, so a big catalog cannot flood the publisher; what was not repaired is still behind, and the next run carries on. An aggregate that cannot be made into a valid event (for example an image that is not ready) is skipped and logged, the others go on. A chunk and a change of its vendors' status run one after the other (a Postgres advisory lock per vendor). A chunk checks its aggregates again before it commits; one that lost a race with an approval or an archive is rolled back, tried once more, and otherwise left to the next run (a resync says so).

**Resync on demand** needs no answer from the central app:

```
python -m vendor_api.cli resync --vendor <slug or id>      # its page, status and every product
python -m vendor_api.cli resync --product <id>             # one product
python -m vendor_api.cli resync --vendor <slug> --product <sku>   # a SKU is unique only per vendor
python -m vendor_api.cli resync --all                      # everything
```

It writes a `published` event for what is published, an `unpublished` one for what was published and is not now, and nothing for what never was (so it is also the **first sync** of a catalog published before this phase). It prints how many events it wrote, and how many it left alone because one was already waiting. Each run writes new versions (it is a deliberate re-send); it does not pile on top of events still waiting. While more than `RECONCILE_MAX_PENDING` events wait in the outbox it **waits** for the worker to deliver them (and gives up only after two minutes without the backlog shrinking, which means nobody is delivering), because a second run would start again from the first aggregates and a catalog bigger than the limit would never be finished. It never asks the central app, so after a restored vendor-api database (versions below what the central app holds) it can write a version the central app ignores as stale; the nightly reconciliation, which compares, is the repair for that. A status change after a repair continues above the repair's version, and a product's `version` follows its events.

Operating all of this (running and scaling the worker, reading and retrying a dead event, a refused key, resyncing a vendor, the central app being down for days) is in [docs/runbooks/central-publishing.md](../../docs/runbooks/central-publishing.md). `tests/test_e2e_publishing.py` runs the whole flow against Postgres, Redis and the real stub receiver (`services/central-stub`, installed by the CI job; the test skips without it): publish, withdraw on suspension, restore on reinstatement, the stub failing then recovering, a refused signature, one aggregate failing without blocking another, a worker that crashes mid-send (the sweeper recovers it and the repeat is a `duplicate`), and a dead event found and retried through the admin API.

### The outbox for admins: find, inspect, retry

Part of the admin group (identity-api tokens, role `vendor_reviewer` or `super_admin`; a vendor token is `401`). The admin who retries is always the token's `sub`: an `actor_id` in a query, a header or a body is never read.

| Endpoint | What it does |
| --- | --- |
| `GET /v1/admin/outbox` | Events, paged (`limit` 1 to 100, `offset`, a `total`), **without their bodies**. Filters: `status` (`pending`, `sending`, `sent`, `dead`), `state` (`waiting`: not tried yet; `retrying`: tried and will be again, or being sent; `failed`: dead; `delivered`: sent; both filters apply together), `aggregate_type` (`brand_profile`, `product`, `vendor`, `commission`) and `vendor_id`. `counts` gives all and each state over the whole outbox (only `aggregate_type` and `vendor_id` narrow them). Newest first; with no `status` filter the **`dead` ones come first**, since they need a person. Each item has `subject` (the product title or brand name, never empty), `vendor_name`, `last_attempt_at`, the attempt count, `last_error` (a short reason, at most 1000 characters, never a copy of the response) and the times (`created_at`, `next_attempt_at`, `locked_at`, `sent_at`) |
| `GET /v1/admin/outbox/{id}` | One event with its **payload** (the event body as it was sent) and its **history**, oldest first: every delivery attempt the worker made (what came of it) and every retry (with the admin's id). `404 outbox_event_not_found` |
| `POST /v1/admin/outbox/{id}/retry` | A `dead` event goes back to `pending`: attempts start from zero, it is due now, `last_error` stays (why it died is not lost). A `pending` event becomes due now and keeps its attempts. The log records the admin. **`409 invalid_outbox_status`** while it is `sending` or once it is `sent`. Nothing is sent by the request: the worker sends it in its turn |
| `POST /v1/admin/outbox/retry-dead` | Every `dead` event back to `pending` in one statement, each with its log entry: `{"retried": n}` |
| `GET /v1/admin/outbox/stats` | `pending`, `sending` and `dead` counts and `oldest_due_age_seconds` (how long the oldest `pending` event whose time has come has waited; `null` when none is due) |

**Retrying never skips an earlier version.** The worker's claim leaves an event alone while an earlier version of its aggregate is `pending` or `sending`, so a retried version waits behind one that is still queued. (A *later* version may already have been delivered, since a dead event does not block newer ones; the central app answers `200 stale` to the old one, so it cannot take the central app back in time.)

**Monitoring.** `GET /ready` carries the same four numbers as `outbox` (null when they cannot be read). They never change the probe's verdict: alert on `dead > 0` and on `oldest_due_age_seconds` growing (the worker is down or stuck).

**The log** is `outbox_event_log` (migration 0010), one row per step, written by the worker in the same transaction as the result (`sent (HTTP 200)`, `failed, will try again in 30 s: HTTP 503`, `failed for good: HTTP 422: schema_invalid`, a refused signature kept for later) and by the retry. It goes with its event when the retention job removes it (30 days after it was sent; the latest row of each aggregate, and so its log, stays), and an attempt is only logged by the worker that still holds the claim. Signatures are never stored, and no answer of these endpoints carries a signature, a key id or a secret (a test checks).

### Reviews

Everything a vendor submits (a brand profile version, a product revision) stays pending until an admin reviews it.

- **A review points at the exact version row**, not at "the profile" or "the product": a real foreign key to a `brand_profiles` row (one row per version) or a `product_revisions` row. So "the version reviewed" is that row's `version`, a later edit cannot change what was reviewed, and the reference is checked by the database. (A polymorphic `subject_id` plus a version number could not be a foreign key.) Each reference is composite with `vendor_id`, so a review and its subject always belong to the same vendor, and a version that has been reviewed cannot be deleted.
- **At most one pending review per version**, by two partial unique indexes. A decided version can be reviewed again, with a new review row.
- **Rules in the database**: a `rejected` review needs a non-empty `reason`; an `approved` or `rejected` one needs `reviewer_id` and `decided_at`; a `withdrawn` one has a time but no reviewer (it is the vendor's); a `pending` one has neither; `decided_at` is not before `submitted_at`; `reason_code` is one of the list, and only a `rejected` review has one.
- **The reviewer** is an identity-api admin: only the UUID is stored, and it always comes from the verified token, never from the request body.
- **A decided review is a record** (migration 0006): a trigger lets a `pending` review change only its decision columns (to `approved`, `rejected` or `withdrawn`); once decided, nothing changes, so a review is never reopened in place. What it reviews (`vendor_id`, `subject`, `brand_profile_id`, `product_revision_id`) and `submitted_by`/`submitted_at` never change, even while pending. Reviews are never deleted: DELETE and TRUNCATE raise.
- **Queue indexes** for Phase 3: pending reviews by `submitted_at` (a partial index), reviews by vendor and status, and by status and `submitted_at`. Plus full indexes on `brand_profile_id` and `product_revision_id` (0006), for the foreign-key checks and "every review of this version".
- **`review_events` cannot be changed**, even by a bug in the application: a trigger raises for every UPDATE and DELETE, and another for TRUNCATE. The application should only ever INSERT; the trigger is the backstop. `vendor_status_events` has the same guards (its TRUNCATE trigger came in 0006).

```sh
alembic upgrade head
alembic downgrade base
alembic revision --autogenerate -m "<message>"   # then review the generated file
alembic check                                    # fails if models and migrations differ
```

## Behaviour worth knowing

- `GET /health` is liveness only. `GET /ready` checks Postgres and Redis (2 second timeout each) and returns 503 if either fails; it also carries the outbox counts (`outbox`), which never change the verdict. It needs no token, so one round of checks runs at a time and its answer stands for 2 seconds: a burst of probes opens one set of connections, not one per request.
- Every response has an `X-Request-ID` header. A sane incoming value is reused; it is also in every log line. CORS exposes it and `Retry-After` (on a 429) to the allowed origins.
- A request body may be 64 KiB and take 30 seconds to arrive: more is `413 content_too_large` or `408 request_timeout`, before anything is parsed or any token checked. Signup, products and the delivery section may send 256 KiB; a product file has its own limit (`IMPORT_MAX_BYTES`) and 110 seconds (`408 upload_timeout`).
- A `422 validation_error` lists at most 500 problems.
- Every response carries `X-Content-Type-Options`, `Referrer-Policy`, `Content-Security-Policy` (not `/docs`) and, in `prod`, `Strict-Transport-Security`.
- Logs are one JSON object per line on stdout. A database error is logged without its message, which can quote a row: its type, SQLSTATE and constraint are there.
- Errors always look like `{"error": {"code", "message", "request_id", "details"?}}`. Unhandled errors return a generic message; details go to the log only.

## Checks (run by CI)

```sh
ruff check . && ruff format --check . && mypy && pytest
```

Database tests run against real Postgres from `DATABASE_URL` and are skipped when it is unset (CI sets it). Locally, with the root docker-compose running:

```sh
DATABASE_URL=postgresql://shazlo:<password>@localhost:5432/vendor_test pytest
```

The suite drops and recreates the schema (`alembic downgrade base` then `upgrade head`) and refuses any database whose name is not `test` or `*_test`.

The end-to-end tests (`test_e2e_auth.py` for sign-in and sessions, `test_e2e_catalog.py` for the brand page, the catalog, the review and the vendor account, `test_e2e_publishing.py` for the outbox, the worker and the central app) also need a real Redis in `REDIS_URL`, on a database other than 0 because they empty it (CI sets one), and are skipped without it. Cloudinary is the one fake in them: nothing talks to the network. `test_e2e_publishing.py` also needs the stub receiver, which CI installs from its path (`pip install --no-deps -e ../central-stub`, once the shared packages are installed); without it that test is skipped. The contract tests (`test_central_contract.py`, `test_central_events.py`) read the schemas and examples in `docs/adr/0003-contract/`.

## Docker

```sh
docker build -f services/vendor-api/Dockerfile -t vendor-api .
```

Run it from the repository root: the build context must include `packages/py-auth` and `packages/py-security`, and `docs/adr/0003-contract/schemas` (the image sets `CONTRACT_DIR` to its copy). The image runs as a non-root user on port 8002 and has a healthcheck on `/health`. The same image runs the publisher worker: `python -m vendor_api.worker` (compose service `vendor-worker`, which turns the healthcheck off because the worker serves no `/health`).
