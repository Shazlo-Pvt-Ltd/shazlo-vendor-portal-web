# identity-api

The sign-in service for Shazlo-One admins. It stores admins and roles, signs RS256 access tokens, publishes the public keys as a JWKS, keeps admin sessions (refresh tokens) in Redis and rate limits the auth endpoints. Other services verify its tokens locally with [`packages/py-auth`](../../packages/py-auth/README.md), without calling it per request.

- Design: [ADR 0009, the auth model](../../docs/adr/0009-auth-model.md) (tokens, audiences, refresh families, roles, rotation).
- Operations: [runbook: rotate the JWT signing key](../../docs/runbooks/jwt-key-rotation.md).
- Scope: [Phase 1 of the roadmap](../../docs/ROADMAP.md#phase-1-identity-api-shazlo-one-admins).

## Run locally

You need Python 3.12+ and Docker. All commands are copy-paste; replace the values in angle brackets.

**1. Postgres and Redis**, from the repository root:

```sh
cp .env.example .env              # set POSTGRES_PASSWORD
docker compose up -d postgres redis
docker compose ps                 # both report "healthy"
```

The first start creates the `identity` and `identity_test` databases.

**2. Install**, in `services/identity-api`:

```sh
cd services/identity-api
python -m venv .venv && . .venv/bin/activate
pip install --require-hashes -r requirements-dev.txt   # third-party packages, hash-locked
pip install --no-deps -r requirements-shared.txt        # packages/py-auth and py-security, from the repository path
pip install --no-deps -e .
cp .env.example .env
```

**Updating the lock.** `requirements-dev.txt` (CI and local development) and `requirements.txt` (the image) pin every third-party package, including py-auth's and py-security's, to one version with its hashes; `pyproject.toml` keeps the ranges. After changing a dependency in `pyproject.toml` (or in a shared package's), run `pip install uv && bash .github/scripts/lock-python.sh` from the repository root and commit the locks with the change. It skips releases younger than 7 days; the script's header shows how to let a security fix through. Dependabot bumps the locks pin by pin; if its PR fails services-ci's install or `pip check`, run the script on its branch.

In `.env`, put your `POSTGRES_PASSWORD` into `DATABASE_URL` (the database is `identity`). If you will call the API with curl or from Safari over plain `http`, also set `COOKIE_SECURE=false` (see Cookies and CORS below). The rest of the defaults work.

**3. Key, schema, first admin**:

```sh
python -m identity_api.cli generate-key       # writes .keys/<kid>.pem (git-ignored); .env already has JWT_KEYS_DIR=.keys
alembic upgrade head
SEED_ADMIN_EMAIL=admin@shazlo.test SEED_ADMIN_PASSWORD='<at least 12 characters>' python -m identity_api.cli seed
```

The seed creates the roles and one `super_admin` who must change the password at the first login. It is safe to run again: an existing admin is never touched. Without the two variables it asks in the terminal.

**4. Start and sign in**:

```sh
uvicorn identity_api.main:app --reload --port 8001 --no-proxy-headers
```

```sh
# log in: the response has "must_change_password": true and an access_token
curl -s -c jar -b jar localhost:8001/v1/auth/login \
  -H 'content-type: application/json' \
  -d '{"email": "admin@shazlo.test", "password": "<the seed password>"}'

# set your own password with that access_token; the response has a normal access_token
curl -s -c jar -b jar localhost:8001/v1/auth/change-password \
  -H "authorization: Bearer <access_token>" -H 'content-type: application/json' \
  -d '{"current_password": "<the seed password>", "new_password": "<a new password>"}'

# who am I?
curl -s localhost:8001/v1/me -H "authorization: Bearer <the new access_token>"
```

Interactive docs: <http://localhost:8001/docs> (OpenAPI JSON at `/openapi.json`). They are served unless `ENV=prod`. In Swagger, press Authorize and paste an access token to try the other endpoints.

The app refuses to start if `DATABASE_URL`, `REDIS_URL` or the JWT keys are missing.

## Cookies and CORS (local development)

- The **refresh token** is an `HttpOnly` cookie named `__Host-identity_refresh` on path `/` and is never in a response body (vendor-api uses `__Host-vendor_refresh`, so the two never share a cookie). Browsers accept a `__Host-` name only from this host itself, so no other host under the parent domain can set it ([ADR 0009](../../docs/adr/0009-auth-model.md)). With `COOKIE_SECURE=false` it is `identity_refresh` on path `/v1/auth`; with `true` that name is never read, and is expired whenever a session is set or cleared (a session that has only the plain cookie has to sign in again). The browser keeps it; JavaScript only ever holds the 15-minute access token.
- **`COOKIE_SECURE=true`** (the default) works on `http://localhost` in Chrome and Firefox, which treat localhost as secure (Chrome takes the `__Host-` name there too). Safari and curl do not, so set `COOKIE_SECURE=false` locally for them. Never in production: `ENV=prod` refuses `COOKIE_SECURE=false`.
- **`SameSite=Strict`**: the shell (`http://localhost:5192`, or `4192` for `vite preview`) and this API (`http://localhost:8001`) are the same site because ports do not count, so the cookie is sent. In production they share a parent domain, which also makes them the same site.
- **Host-only:** the cookie has no `Domain` attribute, so the browser sends it back only to this API's own host, never to vendor-api or another service under the same parent domain. There is no setting for it.
- **CORS**: the shell's exact origin must be in `CORS_ALLOWED_ORIGINS` (comma separated; no wildcard, because credentials are allowed), and its requests need `credentials: "include"` so the cookie is sent to `/v1/auth/refresh` and `/v1/auth/logout`.
- Refresh from **one place** in the shell if you can. Two tabs that refresh with the same token at once do not end the session: the second request, within 10 seconds of the first use (`REFRESH_REUSE_GRACE_SECONDS`), gets `409 refresh_conflict`, and a retry works because the browser already holds the new cookie. A used token that comes back later revokes the whole family.

## First admin (seed)

The first `super_admin` is created from the command line; there is no sign-up endpoint. Run it after `alembic upgrade head`:

```sh
SEED_ADMIN_EMAIL=admin@example.com SEED_ADMIN_PASSWORD='<at least 12 characters>' \
  python -m identity_api.cli seed
```

- `SEED_ADMIN_NAME` is optional (default `Super Admin`). Without the two required variables the command asks in the terminal; in a non-interactive shell it stops with an error.
- It creates the `super_admin` and `vendor_reviewer` roles and one admin who **must change the password at the first login**.
- It is safe to run again: existing roles and an existing admin are left untouched, so a changed `SEED_ADMIN_PASSWORD` never overwrites a password someone has since set.
- The password follows the policy (`PASSWORD_MIN_LENGTH`, default 12 and no less in `prod`; at most 128; not the email, not a common password, not only the email's name or Shazlo's with digits or symbols, not only symbols, at least 4 different characters) and is hashed with Argon2id. The password and its hash are never printed.
- `ARGON2_MEMORY_COST_KIB`, `ARGON2_TIME_COST` and `ARGON2_PARALLELISM` set the hashing cost (OWASP baseline by default; `ENV=prod` refuses a cost below every OWASP setting: at least 47104 KiB for 1 pass, 19456 for 2, 12288 for 3, 9216 for 4, 7168 for 5 or more). A stored hash weaker than the cost is rehashed on the next successful login; a stronger one is kept, so lowering the cost changes new passwords only. Hashing itself is `packages/py-security`.

## Layout

```
identity_api/
  app.py        create_app() factory (settings and readiness checks can be injected in tests)
  main.py       `app = create_app()` for uvicorn
  api/          routers: health, JWKS, auth, me, admins; deps.py (current_admin, require_role)
  core/         settings, JSON logging, request-ID middleware, error handlers
  db/           models, declarative base (constraint naming convention), async engine and sessions
  migrations/   Alembic env and versions (runs on a sync psycopg engine)
  services/     business logic, free of HTTP concerns (auth, admins)
  core/security.py  wires the shared `packages/py-security` code (key ring, token issuer, refresh-token store, rate limiter, passwords) to this service's settings
  cli.py        `seed` and `generate-key`
```

## Settings

Read from the environment (and `.env`). Names are the upper-case field names. Full list with comments in [`.env.example`](.env.example).

| Setting | Default | Notes |
|---|---|---|
| `DATABASE_URL` | none (required) | `postgresql://`, `postgresql+asyncpg://` or `postgresql+psycopg://`. `prod` refuses to start unless it verifies the server: add `?sslmode=verify-full&sslrootcert=<CA file>`. In `prod`, `/ready` fails while its login is a superuser or has other rights on the server; see Database |
| `DATABASE_ALLOW_PRIVATE_WITHOUT_TLS` | `false` | The opt-out in `prod`, for a database reached over a Unix socket, localhost or a private network only (a URL naming any other host is still refused) |
| `REDIS_URL` | none (required) | `redis://` or `rediss://` |
| `ENV` | none (required) | `dev`, `test` or `prod`; `prod` turns off `/docs` and refuses unsafe settings. Every deployment must set it |
| `LOG_LEVEL` | `INFO` | |
| `CORS_ALLOWED_ORIGINS` | `http://localhost:5192,http://localhost:4192` | the Shazlo One shell (dev server, preview): comma separated; credentials allowed for these only; `X-Request-ID` and `Retry-After` are exposed to them. Exact origins (no path, no wildcard); in `prod` the app refuses to start unless they are public `https` ones |
| `COOKIE_SECURE` / `COOKIE_SAMESITE` | `true` / `strict` | refresh-token cookie (always host-only: no `Domain` attribute) |
| `JWT_ISSUER` | `http://localhost:8001` | `iss` claim. `ENV=prod` requires this service's public `https` URL (not the default, not localhost), and vendor-api's `IDENTITY_ISSUER` must be the same value |
| `JWT_KEYS_DIR` / `JWT_KEYS` | none (one is required) | RS256 keys: a directory of `<kid>.pem` files and/or JSON `{"<kid>": "<PEM>"}`; the app refuses to start without a key, or (on Linux/macOS) with a private key file other users can read (looser than `0600`, or `0640` if owned by root) |
| `AUDIENCE_ROLES` | `vendor-api` for `super_admin` and `vendor_reviewer` | JSON `{"<service>": ["<role>", ...]}`; must not list `identity-api`; see Auth endpoints |
| `JWT_SIGNING_KID` | the only key, if there is just one | which key signs; the others are published in the JWKS only |
| `ACCESS_TOKEN_TTL_SECONDS` | `900` | 1 to 3600 |
| `EXCHANGED_TOKEN_TTL_SECONDS` | `300` | 30 to 900; tokens from `POST /v1/auth/token`, capped at the asking token's `exp` |
| `REFRESH_TOKEN_TTL_DAYS` / `REFRESH_FAMILY_MAX_DAYS` | `7` / `30` | |
| `REFRESH_REUSE_GRACE_SECONDS` | `10` | 0 to 60; a used refresh token that comes back within this many seconds gets `409 refresh_conflict` instead of revoking the family |
| `RATE_LIMIT_LOGIN_IP` / `RATE_LIMIT_LOGIN_EMAIL` | `20/60` / `5/900` | `<limit>/<window seconds>`; the email limit is per (email, client IP); see Rate limiting |
| `RATE_LIMIT_LOGIN_EMAIL_GLOBAL` | `50/3600` | logins for one email from any IP |
| `RATE_LIMIT_REFRESH_IP` / `RATE_LIMIT_REFRESH_SESSION` | `60/60` / `20/60` | |
| `RATE_LIMIT_TOKEN_IP` / `RATE_LIMIT_TOKEN_ADMIN` | `120/60` / `60/60` | |
| `RATE_LIMIT_CHANGE_PASSWORD_ADMIN` | `5/900` | |
| `RATE_LIMIT_FAIL_CLOSED` | `login,change_password` | endpoints that answer 503 when Redis is down; the others skip the limit |
| `RATE_LIMIT_HMAC_KEY` | random per process (required in `prod`) | keys the hashes of emails and IPs in Redis; every instance must share it; at least 32 characters (empty counts as unset) |
| `RATE_LIMIT_IPV6_PREFIX` | `64` | IPv6 clients are counted per network of this many bits |
| `TRUSTED_PROXIES` | none | CIDRs of the reverse proxies whose `X-Forwarded-For` is believed, comma separated; `prod` refuses a network wider than a `/8` (IPv6: `/7`) |

## Database

Async SQLAlchemy 2 with `asyncpg` for the app; Alembic runs on a sync engine (psycopg 3). `DATABASE_URL` may use `postgresql://`, `postgresql+asyncpg://` or `postgresql+psycopg://`: each side picks its own driver, and both read `sslmode` and `sslrootcert` from it.

| Table | Notes |
|---|---|
| `admins` | UUID `id`; `email` unique and stored trimmed and lower-cased (a check constraint enforces it, so uniqueness is case-insensitive in the DB); `password_hash`, `display_name`, `is_active`, `must_change_password` (default true), `created_at`, `updated_at`, `last_login_at` |
| `roles` | `name` primary key (`super_admin`, `vendor_reviewer`, later `<area>_<role>`), `description` |
| `admin_roles` | many to many; deleting an admin removes its links, a role still assigned cannot be deleted |

Migration `0001` seeds the `super_admin` and `vendor_reviewer` roles. Refresh tokens live in Redis (ADR 0009), so there is no token table.

```sh
alembic upgrade head                 # uses DATABASE_URL (or .env)
alembic downgrade base
alembic revision --autogenerate -m "<message>"   # then review the generated file
alembic check                        # fails if models and migrations differ
```

In a container: `docker compose exec identity-api alembic upgrade head`.

**Production login.** Migrations and `seed` run as the owner of the tables. The API itself should log in as `identity_app`, which can only read and write the rows it needs: [`app_login.sql`](app_login.sql) holds its rights, and [step 4 of the go-live guide](../../docs/go-live.md) sets it up. In `prod`, `/ready` refuses a login that is a superuser, may create roles or databases, bypasses row security, may replicate, or may run programs or read or write files on the server, itself or through a role it is a member of. That includes the admin login a database provider hands out. It does not refuse a plain owner login. A migration that adds a table must add its rights to `app_login.sql` (`tests/test_app_login.py` runs the API with those rights only).

## Tokens and keys

- `TokenIssuer` (from [`packages/py-security`](../../packages/py-security/README.md), built in `core/security.py`) signs RS256 access tokens: `iss`, `sub`, `aud` (one service), `roles`, `iat`, `exp` (15 minutes), `jti`, with the `kid` in the header. identity-api's own tokens also carry `session_version` (below); exchanged tokens do not. No email or name goes into the token.
- `GET /.well-known/jwks.json` serves the public keys with `Cache-Control: max-age=600`. It is built from public keys only.
- Keys are RSA 2048-bit or larger. A key that is only published (not signing) may be configured as a public PEM.
- Rotation is a configuration change; follow [the runbook](../../docs/runbooks/jwt-key-rotation.md).

## Endpoints

The live reference is the OpenAPI document at `/docs` (dev). Every error is `{"error": {"code", "message", "request_id"}}`.

### The committed OpenAPI document

`openapi.json` (next to this README) is generated from the app and committed. The Shazlo-One shell (`apps/shazlo-one`) builds its typed client from it with `openapi-typescript` (`npm run api:types -w @shazlo/shazlo-one` → `src/api/identity.d.ts`), and CI's `api:check` fails when that client is stale; the shell's browser mock is checked against it too (`src/mocks/contract.test.ts`). Committing the file means a change that breaks the shell shows up in the pull request that makes it, and the file is the reference in production too, where `/openapi.json` is not served.

```sh
python -m identity_api.cli export-openapi            # rewrite openapi.json
python -m identity_api.cli export-openapi --check    # fail if it is stale (CI checks this through pytest)
```

`tests/test_openapi.py` fails when the file differs from what the app produces, and says how to regenerate it. The output is deterministic (sorted keys, no secrets: the signing key used to start the app is thrown away), and `.gitattributes` keeps it LF on every OS. Every endpoint lists the error codes it can answer, with a description of each, in its `responses`. A new code goes into `ERROR_CODES` in `identity_api/core/errors.py`, into the `error_responses(...)` of the endpoints that can answer it, and into `DOCUMENTED_ERRORS` in `tests/test_openapi.py`, which pins each endpoint's codes so one cannot vanish or move unnoticed; then regenerate the file.

| Endpoint | Notes |
|---|---|
| `GET /health` / `GET /ready` | Liveness; readiness (Postgres and Redis, and in `prod` a database login without rights on the server). |
| `GET /.well-known/jwks.json` | The public keys, `Cache-Control: max-age=600`. |
| `POST /v1/auth/login` | `{email, password}` returns `{access_token, token_type, expires_in, must_change_password, admin}` and sets the refresh cookie. Unknown email, wrong password and inactive admin all give the same `401 invalid_credentials`. |
| `POST /v1/auth/refresh` | Reads the cookie, rotates it and returns the same body as login. A token that was already used gets `409 refresh_conflict` within 10 seconds of its first use (nothing is revoked; retry), and revokes its whole family after that. A rejected token is answered with `401` and the cookie is cleared. With Redis down: `503 service_unavailable`, and the cookie is kept for the retry. |
| `POST /v1/auth/logout` | Revokes the cookie's family and clears the cookie: `204`. With Redis down the family cannot be revoked (it expires on its own): `503 service_unavailable`, and the cookie is cleared all the same. |
| `POST /v1/auth/token` | Bearer identity-api token plus `{"audience": "<service>"}`. Returns a 5-minute token for that one service (`{access_token, token_type, expires_in, audience}`), never outliving the asking token, with no refresh token. The token carries only the admin's roles that are listed for that service. `400 audience_not_exchangeable` for `identity-api` itself, `400 unknown_audience` if the service is not in `AUDIENCE_ROLES`, `403 audience_not_allowed` if none of the admin's roles is listed for it. |
| `GET /v1/me` | The signed-in admin: id, email, display name, roles, `must_change_password`. Never hashes or tokens. |
| `GET /v1/admins/names` | Any signed-in admin. `?ids=` repeated, 1 to 100 admin ids: `{items: [{id, display_name}]}` and nothing else. Unknown ids are left out; a deactivated admin keeps their name. For showing who made a decision that another service recorded by id. |
| `GET /v1/roles` | `super_admin` only (like every endpoint below): the roles that exist, `[{name, description}]`. |
| `GET /v1/admins` | Paged list `{items, total, limit, offset}`. Query: `limit` (1-100, default 25), `offset`, `q` (email or name contains), `role`, `is_active`. |
| `POST /v1/admins` | `{email, display_name, password, roles}` creates an admin with `must_change_password` set. `201`, `409 email_taken` (any letter case), `422 weak_password` / `unknown_role`. |
| `GET /v1/admins/{id}` | One admin, `404 admin_not_found` if unknown. |
| `PATCH /v1/admins/{id}` | Any of `display_name`, `roles`, `is_active`. Deactivating ends all the admin's refresh families and identity-api access tokens; reactivating does not bring them back. Roles reach tokens when the next one is issued (within 15 minutes). `409 cannot_deactivate_self`, `409 last_super_admin` (the last active `super_admin` cannot be deactivated or lose the role). |
| `POST /v1/admins/{id}/reset-password` | `{new_password}` sets a temporary password, sets `must_change_password` and ends all the admin's refresh families and identity-api access tokens. `204`. `409 cannot_reset_self` for one's own account: use `change-password`, which asks for the current password. |
| `POST /v1/auth/change-password` | Bearer token plus `{current_password, new_password}`. Ends every refresh family and every identity-api access token of the admin, the asking one included, and starts a new session (new cookie and token). |

- **Refresh tokens** are 256-bit random values. They exist only in the `HttpOnly` cookie (`Secure` and `SameSite` from settings; see [Cookies and CORS](#cookies-and-cors-local-development)); never in a body or a log. Redis holds only their SHA-256 hash plus the family (hard limit 30 days) and the admin's family set. A token lives 7 days and never outlives its family. The store is `packages/py-security`; every key starts with `identity:` (`identity:rt:<hash>`, `identity:rf:<id>`, `identity:ra:<admin>`, `identity:rg:<admin>`, `identity:rtu:<hash>`, see the package README for the layout).
- **First login:** an admin with `must_change_password` gets an access token with **no roles** and a `must_change_password` claim. Services grant it nothing, and identity-api's own `current_admin` dependency answers `403 password_change_required`. Only `change-password` accepts it. The new token returned by `change-password` is a normal one.
- **Admin changes** (create, edit, reset) check the acting `super_admin` twice: when the request arrives, and again once it holds the row locks, just before it writes. A request that was waiting while its admin was deactivated or reset gets `401 unauthorized`, and `403 forbidden` if they lost the role.
- **Audit log:** every committed admin change writes one JSON log line from the logger `identity_api.audit`: `action` (`admin_created`, `admin_updated` or `admin_password_reset`), `actor_id`, `target_id`, the `request_id`, and for an edit which fields changed with the roles and the active state before and after. Ids and role names only, never an email, a name or a password. `LOG_LEVEL` does not silence it. A refused request, or an edit that changes nothing, writes none. `seed` prints the same `admin_created` line, with `actor_id` null, to its own output, so it reaches your logs only if that output does. These lines are the only record of who made a change, so keep them as long as you need that history.
- **Audiences:** `AUDIENCE_ROLES` (JSON in the environment) maps each other service's name to the roles allowed to get a token for it. It must not include `identity-api`: only login and refresh issue identity-api tokens, so a stolen access token cannot renew itself without the refresh cookie. Adding a service is a settings change only. Roles are read from the database at exchange time, and a token for another audience is rejected by identity-api's own `current_admin` dependency.
- **Ending access tokens early** (#377): each admin has a `session_version` (`admins.session_version`, migration `0002`). identity-api's tokens carry the version they were issued under, and `current_admin` answers `401 unauthorized` to a token of any other version, on every endpoint, change-password and `POST /v1/auth/token` included. A password change, a reset and a deactivation add one, under the row lock, so tokens issued before stop at once instead of within 15 minutes. It is a counter, not a time, because `iat` counts whole seconds: the token a change returns and a token stolen just before it can share the same second. A token without the claim (issued before migration `0002`) counts as version 0 and so lasts until the admin's first change or its own expiry. Each refresh family also carries the version it was started under, and `POST /v1/auth/refresh` refuses a family whose version is not the admin's current one (#383). The database is what says a session is over, so it stays over when Redis fails right after the commit; a refresh racing the change cannot leave with a token of the new version either. A family without the field (started before it existed) counts as version 0. A password change also ends the families before it commits (still holding the row lock): if Redis fails there, nothing is committed and the admin tries again. A reset and a deactivation commit first, so that they take effect with Redis down; if the families then cannot be cleared out of Redis the request answers `500`, although the change is made and those sessions can no longer refresh. A reactivation clears the families before it commits. Limits: a token already exchanged for another service (5 minutes, verified by that service alone) lives out its lifetime; logout and role changes do not move the version.
- `api/deps.py` has the dependencies later endpoints use: `current_admin` (active admin, password already changed), `current_admin_pending_password` and `require_role(...)`. Tokens are verified by `packages/py-auth` (`shazlo-auth`), the same verifier other services use, here fed with this service's own keys. `require_role` is the shared one (`super_admin` always passes) but reads roles from the database, so a role change applies to this API at once.
- Concurrent refreshes with the same token (two tabs at once) do not end the session: reuse inside the grace window (`REFRESH_REUSE_GRACE_SECONDS`, default 10) gets `409 refresh_conflict` and revokes nothing, and the retry succeeds with the new cookie. Reuse after the window revokes the whole family ([ADR 0009](../../docs/adr/0009-auth-model.md)).

## Rate limiting

Fixed-window counters in Redis (`identity:rl:<endpoint>:<scope>:<hash>`), so the limits hold across instances. The limiter lives in [`packages/py-security`](../../packages/py-security/README.md), shared with vendor-api; it is a small interface, so the store can change. The prefix keeps the counters apart from other services on the same Redis. Over a limit the answer is `429 rate_limited` with `Retry-After` (seconds until the window resets, taken from the key's TTL). A fixed window lets a burst of up to twice the limit pass across a window boundary, which is fine for brute-force protection.

| Endpoint | Limited by |
|---|---|
| `POST /v1/auth/login` | client IP, the (email, client IP) pair, and the email alone (email trimmed, lower-cased), counted in that order; a pair that logged in before skips the email-alone counter |
| `POST /v1/auth/refresh` | client IP, and the refresh family (when the cookie is valid) |
| `POST /v1/auth/token` | client IP, and the admin |
| `POST /v1/auth/change-password` | the admin (wrong current passwords only) |

- **Login email counters:** both are counted before the password is checked, so parallel guesses cannot slip past. Unknown emails are counted the same way, so the response does not reveal whether an email exists.
  - The strict one (`RATE_LIMIT_LOGIN_EMAIL`, 5 per 15 minutes) is per (email, client IP) and cleared by a successful login, so in effect it limits failed attempts for one email from one IP. Keyed on the email alone it would let anyone lock any admin out indefinitely with 6 bad logins per 15 minutes, from anywhere.
  - The loose one (`RATE_LIMIT_LOGIN_EMAIL_GLOBAL`, 50 per hour) is per email from any IP and is not cleared by a successful login. It caps guessing spread over many IPs.
  - The checks stop at the first one that refuses, and the narrow ones come first, so a request already refused per IP or per (email, IP) never counts against the email. One client adds at most its per-pair limit to the loose counter.
  - A successful login remembers its (email, client IP) pair for 30 days. Logins from a remembered pair skip the loose counter, so an attacker who fills it from elsewhere cannot lock the admin out of their usual network. If Redis cannot say whether the pair is remembered, the loose counter applies.
  - The trade-off: an attacker with many IPs gets 5 guesses per IP per 15 minutes until the global cap stops them. Filling the global cap blocks the email only from pairs that have not logged in within 30 days (a new network or device). The global limit can be raised or lowered per deployment.
- **A rate-limited refresh keeps its cookie:** the limit says nothing about the token.
- **No plain subjects in Redis:** emails, IPs, admin IDs and families are hashed with HMAC-SHA256 under `RATE_LIMIT_HMAC_KEY`. The key matters because emails are guessable: a plain hash could be reversed from a Redis dump.
- **Change-password counter:** counted before the current password is checked (it limits guesses with a stolen access token) and cleared once the current password verifies, so new passwords the policy rejects do not use it up.
- **Client IP:** the TCP peer, unless it is in `TRUSTED_PROXIES`. Then `X-Forwarded-For` is read from the right and the first address that is not a trusted proxy is the client; what the client wrote further left is ignored. Without `TRUSTED_PROXIES` the header is never read. Start uvicorn with `--no-proxy-headers`, as the image and the commands here do: by default it rewrites the client address from `X-Forwarded-For` itself for a loopback peer (or any peer in `FORWARDED_ALLOW_IPS`), before this rule applies. The flag also makes uvicorn ignore `X-Forwarded-Proto`, so the request scheme is that of the connection from the proxy. Cookie `Secure` comes from settings, not from it. Behind a load balancer, list its network, or every client shares one IP and one limit. An IPv4-mapped IPv6 address (`::ffff:203.0.113.7`) counts as the IPv4 address. For the limits an IPv6 client is its `/64` (`RATE_LIMIT_IPV6_PREFIX`): one host usually holds a whole /64 and could otherwise take a new address for every request.
- **Redis down:** endpoints in `RATE_LIMIT_FAIL_CLOSED` (default `login` and `change_password`: password guessing must stay limited) answer `503 rate_limiter_unavailable`. The others (`refresh`, `token`) skip the limit and log a warning, so signed-in admins keep working. Refresh and login need Redis for sessions anyway (refresh and logout answer `503 service_unavailable` when they cannot reach it); token exchange does not.

## Behaviour worth knowing

- `GET /health` is liveness only. `GET /ready` checks Postgres and Redis, and in `prod` the rights of the database login (2 second timeout each), and returns 503 if any of them fails. It needs no sign-in, so the checks run once at a time and their answer is reused for a second: a burst of probes opens one Postgres connection (two in `prod`), not one each.
- Every response has an `X-Request-ID` header. A sane incoming value is reused; it is also in every log line.
- A request body may be 64 KiB and take 30 seconds to arrive: more is `413 content_too_large` or `408 request_timeout`, before anything is parsed or any token checked.
- A `422 validation_error` lists at most 500 problems.
- Every response carries `X-Content-Type-Options`, `Referrer-Policy`, `Content-Security-Policy` (not `/docs`) and, in `prod`, `Strict-Transport-Security`.
- Logs are one JSON object per line on stdout. A database error is logged without its message, which can quote a row: its type, SQLSTATE and constraint are there.
- Errors always look like `{"error": {"code", "message", "request_id", "details"?}}`. Unhandled errors return a generic message; details go to the log only.

## Checks (run by CI)

```sh
ruff check . && ruff format --check . && mypy && pytest
```

Database tests run against real Postgres from `DATABASE_URL` and are skipped when it is unset (CI sets it). The end-to-end test (`tests/test_e2e_auth.py`) also needs a real Redis in `REDIS_URL`, and **empties that Redis database after each test**: use a database other than 0. Locally, with the root docker-compose running:

```sh
DATABASE_URL=postgresql://shazlo:<password>@localhost:5432/identity_test \
REDIS_URL=redis://localhost:6379/1 pytest
```

The suite drops and recreates the schema (`alembic downgrade base` then `upgrade head`) and refuses any database not named `test` or `*_test`. Each test runs in a transaction that is rolled back, so tests share no rows.

## Docker

```sh
docker build -f services/identity-api/Dockerfile -t identity-api .
```

Run it from the repository root: the build context must include `packages/py-auth` and `packages/py-security`.

Runs as a non-root user on port 8001 and has a healthcheck on `/health`.
