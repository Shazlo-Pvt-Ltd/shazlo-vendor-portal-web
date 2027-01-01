# Going live: what is left

Checked against `main` on 24 December 2026, by reading the code and docs. The settings tables were also tested: each service starts with exactly the settings listed, and stops with an error without each one marked "Does not start". Nothing was deployed for this page. Anything marked **not verified** could not be checked from the repository. Example addresses such as `https://vendors.example.com` are placeholders.

Razorpay and online payments are out of scope for this launch.

## Do first

1. **Create new MongoDB Atlas and Cloudinary credentials** ([#286](https://github.com/Shazlo-Pvt-Ltd/shazlo-vendor-portal-web/issues/286), [#348](https://github.com/Shazlo-Pvt-Ltd/shazlo-vendor-portal-web/issues/348)). The steps and the status are in #286. Do not reuse old values for the new services.

## 1. What is ready

| Piece | Ready | Still lacks |
|---|---|---|
| Seller portal (`apps/vendor-portal`) | Screens built; sign-up, brand page and store details on real routes | End-to-end test on the real API (#223) |
| Shazlo One and its Vendors module (`apps/shazlo-one`, `apps/vendor-admin`) | Built on real routes; browser tests of the shell on the real stack | Production module registry (#350); full run on the real services (#300, #321) |
| identity-api | Built, with CLI and Docker image | Hosting and settings only. No Microsoft single sign-on (#402) |
| vendor-api: seller app, admin app, worker | Built, one Docker image for all three | Hosting and settings only |
| Publishing to the central app | Outbox, worker and reconciliation built, tested against `central-stub` | The central app's receiver and sign-off ([ADR 0003](adr/0003-central-app-publishing-contract.md), #179) |
| Legacy `app/` and `backend/` | Stay as they are | New credentials (step 1 of "Do first"); the `backend/` settings in step 8. Moving old brands and products to Postgres (roadmap Phase 8) is not built |

No GitHub workflow deploys anything. GitHub lists Vercel deployments from October 2026; which projects are connected today is **not verified**.

## 2. Decide or provide before deploying

| What | Who | Notes |
|---|---|---|
| Create new credentials | Owner of the Atlas, Cloudinary and Render accounts (Naman to confirm who) | Steps in #286 |
| Hosting for five processes (identity-api, seller app, admin app, worker, and the events app on a private network) and three static sites | Naman | Not chosen ([roadmap](ROADMAP.md), open items). Each front end has a `vercel.json` |
| Domains, with HTTPS | Naman | Six addresses: three sites, three APIs. The portal and seller API must be **same-site** (share a parent domain), and so must Shazlo One and identity-api, or the `SameSite=Strict` sign-in cookie is not sent. Shazlo One and the Vendors module must be on different origins |
| Postgres 16 and Redis 7 | Naman | Redis with a password, persistence and no public port. The vendor database owner needs `CREATEROLE` |
| Email provider (SMTP) | Naman | `starttls` or `ssl`. The sender address must be one the provider lets you use |
| Cloudinary account and keys | Naman | Without them product and brand images cannot be uploaded |
| Signing keys, payout key, rate-limit keys, database passwords | Whoever deploys | Make new ones; keep them in the host's secret store; back up the payout key (lose it and saved payout numbers cannot be opened) |
| First super admin's email and password | Naman | Step 6 |
| Central app address, key id and shared secret | Central app's owner, with Naman | Can wait: events queue until publishing is on |
| Admin settings on GitHub (#422, #349) | A repository admin | Dependabot alerts, branch rules. Secret scanning and push protection are listed in #286 |

## 3. Deploy steps

Run from the repository root. `-e NAME` passes the value from your shell, so secrets are not typed into the command.

### Step 1: build the images

```sh
docker build -f services/identity-api/Dockerfile -t identity-api .
docker build -f services/vendor-api/Dockerfile -t vendor-api .
```

### Step 2: databases

Create two databases, one for identity-api and one for vendor-api, each with its own owner login. Do not use the local `docker-compose.yml` for production: it sets `ENV: dev`.

**TLS.** With `ENV=prod` every process refuses a `DATABASE_URL` that does not verify the server. End it with `?sslmode=verify-full&sslrootcert=<CA file>`: the CA certificate your Postgres host gives you, mounted into the container (for a certificate from a public CA, the image's own `/etc/ssl/certs/ca-certificates.crt`; `sslrootcert=system` is not supported). The apps, `/ready` and the migrations all read these two parameters, or `PGSSLMODE` and `PGSSLROOTCERT`. Use the same ending for the owner's URL in steps 3 and 4: those commands run without `ENV`, so nothing checks it for you. Tested against a local server with its own CA; the certificate of the hosted database is **not verified**.

The `docker run` commands below mount that file with `-v "$DB_CA_FILE:/run/db-ca.pem:ro"`: set `DB_CA_FILE` to its full path on your machine and use `sslrootcert=/run/db-ca.pem`. The container user (uid 10001) must be able to read it. Leave the `-v` out if you use the image's own file or the opt-out below. They pass `DATABASE_URL` and not the `PG…` variables, so put both parameters in the URL.

Only for a database on the same machine or a private network, set `DATABASE_ALLOW_PRIVATE_WITHOUT_TLS=true` instead. It accepts a Unix socket, localhost, a private address or a private network's own host name (no dot, or ending in `.internal`), and nothing else.

### Step 3: migrations

With `DATABASE_URL` set to the **owner** of that database:

```sh
docker run --rm -v "$DB_CA_FILE:/run/db-ca.pem:ro" -e DATABASE_URL identity-api alembic upgrade head
docker run --rm -v "$DB_CA_FILE:/run/db-ca.pem:ro" -e DATABASE_URL vendor-api alembic upgrade head
```

### Step 4: separate logins for the running services

**The four vendor processes.** Still as the owner of the vendor database. Passwords: at least 16 characters of letters, digits and `- . _ ~` (for example `openssl rand -hex 24`), all different. The example passwords in `.env.example` are refused.

```sh
docker run --rm -v "$DB_CA_FILE:/run/db-ca.pem:ro" -e DATABASE_URL -e VENDOR_SELLER_DB_PASSWORD -e VENDOR_ADMIN_DB_PASSWORD -e VENDOR_WORKER_DB_PASSWORD -e VENDOR_RECEIVER_DB_PASSWORD vendor-api python -m vendor_api.cli db-logins
```

It creates `vendor_seller_app`, `vendor_admin_app`, `vendor_worker_app` and `vendor_receiver_app`. It sends Postgres a SCRAM verifier, never the password; if your host accepts only clear-text passwords it stops with Postgres's reason (whether yours does is **not verified**). Each process then uses its own login in `DATABASE_URL`.

**identity-api.** Create its login `identity_app` with an administrator login of the Postgres server, connected to the identity database (`psql`). `\password` asks for the password and sends only its hash:

```
CREATE ROLE identity_app LOGIN;
\password identity_app
```

Then, as the **owner** of the identity database, give it its rights:

```sh
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f services/identity-api/app_login.sql
```

(`psql` runs on your own machine here, not in the container, so `sslrootcert` in its URL must be the path of `$DB_CA_FILE`.)

Run that again after a release that changes the file. Migrations and the first super admin (step 6) keep using the owner login. Never give a service the admin ("master") login that a provider hands out, superuser or not: with `ENV=prod`, `/ready` on identity-api fails while its login is a superuser, may create roles or databases, bypasses row security, may replicate, or may run programs or read or write files on the server, itself or through a role it is a member of. It does not fail for an owner login without those rights, so check this one yourself.

### Step 5: keys

Two separate signing keys, one per service:

```sh
python -m identity_api.cli generate-key --dir <secure dir>
python -m vendor_api.cli generate-key --dir <other secure dir>
python -m vendor_api.cli generate-payout-key
python -c "import secrets; print(secrets.token_hex(32))"
```

Give a key to its service as `JWT_KEYS` (JSON) or `JWT_KEYS_DIR` (files; they must be readable by the container user, uid 10001, and by nobody else). Run the last command twice: each service gets its own `RATE_LIMIT_HMAC_KEY`. See [key rotation](runbooks/jwt-key-rotation.md).

### Step 6: first super admin

```sh
docker run --rm -v "$DB_CA_FILE:/run/db-ca.pem:ro" -e ENV -e DATABASE_URL -e DATABASE_ALLOW_PRIVATE_WITHOUT_TLS -e REDIS_URL -e JWT_ISSUER -e RATE_LIMIT_HMAC_KEY -e SEED_ADMIN_EMAIL -e SEED_ADMIN_PASSWORD identity-api python -m identity_api.cli seed
```

`DATABASE_URL` is the identity database's owner login here. The command prints an `identity_api.audit` line for the admin it creates; keep it with the service's log. The password must be changed at the first sign-in. Do not run `seed-dev` in production (it refuses).

### Step 7: start the processes

| Process | Image and command | Port |
|---|---|---|
| identity-api | `identity-api` (default command) | 8001 |
| Seller app | `vendor-api` (default command) | 8002 |
| Admin app | `vendor-api`, `uvicorn vendor_api.admin_main:app --host 0.0.0.0 --port 8004 --no-proxy-headers`; point the healthcheck at 8004 | 8004 |
| Worker | `vendor-api`, `python -m vendor_api.worker`; disable the healthcheck; allow 45 seconds to stop | none |
| Events app (when Core sends orders) | `vendor-api`, `uvicorn vendor_api.events_main:app --host 0.0.0.0 --port 8005 --no-proxy-headers`; set `INTERNAL_HMAC_SECRET_INBOUND` (and `INTERNAL_HMAC_KEY_ID_INBOUND` if Core's key id is not `k1`), a `DATABASE_URL` with the `vendor_receiver_app` login (`sslmode=verify-full`, as below) and the seller app's `REDIS_URL`, `JWT_ISSUER`, SMTP and `PORTAL_BASE_URL` settings; run it with the container limits below; point the healthcheck at 8005. **Private network only, never behind a public hostname** | 8005 |

Put an HTTPS proxy in front of the three APIs. Set `ENV=prod` on every one of them.

Run every container with the limits the local stack and CI run with: no Linux capabilities, no way to gain rights, and a read-only filesystem with only `/tmp` writable. With `docker run`:

```sh
--cap-drop ALL --security-opt no-new-privileges --read-only --tmpfs /tmp:size=64m,mode=1777
```

On another host, set the same in its own settings (on Kubernetes, the container's `securityContext`). The images already run as uid 10001 and hold no setuid program. Mount `JWT_KEYS_DIR` read-only if you use it, and give `generate-key --dir` a writable mount if you run it in a container.

Give the proxy limits of its own, as a second layer in front of the ones in the services:

| Proxy limit | Value |
|---|---|
| Request body | 1 MB; on the seller app 3 MB, to let product files through (`IMPORT_MAX_BYTES`, default 2 MB) |
| Time for a request to arrive | 30 seconds for the headers, 120 for the body |
| Open connections per client | A limit that fits your traffic |

**identity-api**

| Setting | What it is | Example | Without it |
|---|---|---|---|
| `ENV` | `prod` | `prod` | Does not start |
| `DATABASE_URL` | The `identity_app` login | `postgresql://identity_app:<password>@db.example.com:5432/identity?sslmode=verify-full&sslrootcert=/run/db-ca.pem` | Does not start; with a superuser or provider admin login `/ready` fails |
| `REDIS_URL` | Sessions and rate limits | `rediss://:<password>@redis.example.com:6379/0` | Does not start |
| `JWT_ISSUER` | Its own public https address | `https://identity.example.com` | Does not start |
| `JWT_KEYS` or `JWT_KEYS_DIR` | Its signing key(s) | `/run/keys` | Does not start |
| `JWT_SIGNING_KID` | Which key signs | `<kid>` | Needed only with more than one key |
| `RATE_LIMIT_HMAC_KEY` | 32+ random characters | `<random>` | Does not start |
| `CORS_ALLOWED_ORIGINS` | Shazlo One's address | `https://one.example.com` | Does not start (the default is localhost) |
| `TRUSTED_PROXIES` | Your proxy's own network, at most a `/8` (IPv6: `/7`); wider does not start | `10.0.0.0/8` | All users share one rate limit |

**Seller app**

| Setting | What it is | Example | Without it |
|---|---|---|---|
| `ENV` | `prod` | `prod` | Does not start |
| `DATABASE_URL` | The `vendor_seller_app` login | `postgresql://vendor_seller_app:<password>@db.example.com:5432/vendor?sslmode=verify-full&sslrootcert=/run/db-ca.pem` | Does not start; with another login `/ready` fails |
| `REDIS_URL` | **Same value as the admin app** | `rediss://:<password>@redis.example.com:6379/1` | Does not start; if different, suspending a vendor ends no session |
| `JWT_ISSUER` | Its own public https address | `https://api.example.com` | Does not start |
| `JWT_KEYS` or `JWT_KEYS_DIR` | Its own key, never identity-api's | `/run/keys` | Does not start |
| `JWT_SIGNING_KID` | Which key signs | `<kid>` | Needed only with more than one key |
| `PAYOUT_ENCRYPTION_KEYS` | Keys that seal payout numbers | `{"<kid>": "<base64 key>"}` | Does not start |
| `PAYOUT_ENCRYPTION_KID` | The key in use | `<kid>` | Does not start |
| `RATE_LIMIT_HMAC_KEY` | 32+ random characters, not identity-api's | `<random>` | Does not start |
| `CORS_ALLOWED_ORIGINS` | The portal's address | `https://vendors.example.com` | Does not start (the default is localhost) |
| `EMAIL_BACKEND` | `smtp` | `smtp` | Does not start |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURITY` | Mail server; port defaults to `587`, security to `starttls` | `smtp.example.com` | Does not start without the host |
| `SMTP_USER`, `SMTP_PASSWORD` | Mail login, both or neither | `<user>` | Mail may be refused |
| `EMAIL_FROM` | Sender | `Shazlo <no-reply@example.com>` | A default address is used; the provider may refuse it |
| `PORTAL_BASE_URL` | Where email links point | `https://vendors.example.com` | Does not start |
| `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`, `CLOUDINARY_API_SECRET` | Image uploads, all or none | `<value>` | Uploads answer 503 |
| `CLOUDINARY_ROOT_FOLDER` | A folder for this environment | `shazlo-prod` | `shazlo` |
| `TRUSTED_PROXIES` | Your proxy's own network, at most a `/8` (IPv6: `/7`); wider does not start | `10.0.0.0/8` | All users share one rate limit |

**Admin app**

| Setting | What it is | Example | Without it |
|---|---|---|---|
| `ENV` | `prod` | `prod` | Does not start |
| `DATABASE_URL` | The `vendor_admin_app` login | `postgresql://vendor_admin_app:<password>@db.example.com:5432/vendor?sslmode=verify-full&sslrootcert=/run/db-ca.pem` | Does not start; with another login `/ready` fails |
| `REDIS_URL` | **Same as the seller app** | `rediss://:<password>@redis.example.com:6379/1` | See the seller app |
| `IDENTITY_JWKS_URL` | identity-api's public keys | `https://identity.example.com/.well-known/jwks.json` | Does not start |
| `IDENTITY_ISSUER` | identity-api's `JWT_ISSUER`, exactly | `https://identity.example.com` | Does not start; if different, admins get 401 |
| `JWT_ISSUER` | The seller app's value | `https://api.example.com` | Does not start |
| `ADMIN_CORS_ALLOWED_ORIGINS` | The Vendors module **and** Shazlo One | `https://vendor-admin.example.com,https://one.example.com` | Does not start (the default is plain http) |
| `EMAIL_BACKEND`, `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURITY`, `SMTP_USER`, `SMTP_PASSWORD`, `EMAIL_FROM`, `PORTAL_BASE_URL` | As on the seller app (it emails vendors) | as above | As above |

**Worker**

| Setting | What it is | Example | Without it |
|---|---|---|---|
| `ENV` | `prod` | `prod` | Does not start |
| `DATABASE_URL` | The `vendor_worker_app` login | `postgresql://vendor_worker_app:<password>@db.example.com:5432/vendor?sslmode=verify-full&sslrootcert=/run/db-ca.pem` | Does not start (also refuses an over-powered login when publishing) |
| `REDIS_URL`, `JWT_ISSUER`, `EMAIL_BACKEND`, `SMTP_HOST`, `PORTAL_BASE_URL` | As on the seller app: the same start-up checks run | as above | Does not start |
| `CENTRAL_PUBLISHING_ENABLED` | Turns sending on (default `false`) | `true` | Nothing is sent; events queue |
| `CENTRAL_API_URL` | The central app, https | `https://central.example.com` | With publishing on, does not start |
| `CENTRAL_SIGNING_KEY_ID`, `CENTRAL_SIGNING_SECRET` | Agreed with the central app; secret 32+ characters | `<key id>`, `<secret>` | With publishing on, does not start |

`OUTBOX_EVENTS_ENABLED` defaults to `true`. Leave it on, and the same on both web apps. More on publishing: [runbook](runbooks/central-publishing.md).

### Step 8: legacy backend (already hosted)

After rotating, update `MONGODB_URI` and the `CLOUDINARY_*` values, set `TRUST_PROXY` and `CORS_ORIGIN` (every address the site is served from, `https://shazlo.store` and `https://www.shazlo.store` included), and keep `LEGACY_ADMIN_ENABLED` unset. The service does not start without the first two, or with the third on. See [backend/README.md](../backend/README.md). For `app/`, `VITE_PORTAL_URL` is the portal link on the seller page.

### Step 9: module registry

Copy `apps/shazlo-one/registry/example.production.json` to `apps/shazlo-one/registry/production.json`, put your addresses in `url` (the Vendors module) and `summaryUrl` (the admin app), and commit it.

### Step 10: the three front ends

Each is built with `npm run build` in its folder (the repository is an npm workspace; Node versions are in `package.json`). The host's project settings are not in the repository (**not verified**).

| Site | Setting | What it is | Example | Without it |
|---|---|---|---|---|
| `apps/vendor-portal` | `VITE_VENDOR_API_URL` | Seller app | `https://api.example.com` | Build fails on Vercel; page says it is not set up |
| `apps/vendor-portal` | `VITE_MOCK_API` | Leave unset or `off` | `off` | `on` shows demo data |
| `apps/shazlo-one` | `VITE_IDENTITY_API_URL` | identity-api | `https://identity.example.com` | Build fails |
| `apps/shazlo-one` | `VITE_SHELL_REGISTRY` | The file from step 9 | `registry/production.json` | Build fails |
| `apps/vendor-admin` | `VITE_SHELL_ORIGIN` | Shazlo One | `https://one.example.com` | Build fails |
| `apps/vendor-admin` | `VITE_VENDOR_API_URL` | **Admin app**, not the seller app | `https://vendor-admin-api.example.com` | Build fails |

**Check the security header after the first deploy.** The build rewrites `vercel.json` with your addresses; whether Vercel applies a file changed during the build is **not verified**. Open each site and look at the `Content-Security-Policy` response header. If it still names `example.com`, generate the file with the settings above and commit it (in the app's folder, with `VERCEL=1` set: `node scripts/write-vercel-headers.mjs`).

## 4. After deploying

### Checks

1. `/health` on all three APIs answers `{"status": "ok"}`.
2. `/ready` on all three answers 200. In production, identity-api also refuses a database login with rights on the server (step 4), and the vendor apps check their database login and that both apps have the same `REDIS_URL` and `OUTBOX_EVENTS_ENABLED`. Check it again once **both** apps have started. Gate deploys on `/health`, not `/ready`.
3. The worker's log says `publisher started`, or that `CENTRAL_PUBLISHING_ENABLED` is off.
4. Sign in to Shazlo One as the super admin, change the password, open Vendors. Reload: you stay signed in.
5. Sign up as a test vendor in the portal, follow the email link, sign in and reload. Approve the vendor in Shazlo One.
6. One product from draft to published: save store details, create a product with a photo, submit it, approve it in the review queue, and see it approved in the portal. In Vendors, Publishing, its event is pending (publishing off) or sent.

### Rolling back

- **Code:** redeploy the previous images and front-end builds. Whether older code runs on a newer database is **not verified**, so test it before relying on it.
- **Database:** take a backup before every `alembic upgrade head`, and restore it rather than downgrade. `alembic downgrade` drops columns and tables with their data. For example, vendor-api `0019` drops the brand page's `based_in` and the price-rule acceptance and fills empty sign-up fields with placeholders; `0011` drops store details, commissions and size charts; `0008` drops the outbox; `downgrade base` removes everything in both services. `0020` drops product colours, stock and photo slots, and the photos past the tenth. `0021` changes only checks: undoing it loses no data but weakens the freeze on submitted products. `0022` lets the outbox hold commission events; undoing it deletes those events and the dates the rates were agreed.
- **Publishing:** set `CENTRAL_PUBLISHING_ENABLED=false` and restart the worker; events keep queueing. After restoring a database, see "Resyncing" in the [runbook](runbooks/central-publishing.md).

## 5. Known limits at launch

- No online payments, orders, statements or payouts to vendors (payout details are only stored).
- The central app has not signed off the contract; until it receives events, approved content reaches no shoppers through it (#179).
- Bulk import creates drafts without photos.
- Reviews cannot be compared with the sent-back version; commission precision is undecided (#351, #295).
- Images that were signed but never registered are not cleaned up ([vendor-api README](../services/vendor-api/README.md)).
- One database login serves every vendor: the database does not separate one vendor's rows from another's (the application does).
- A module token already issued lives up to 5 minutes after an admin is deactivated ([identity-api README](../services/identity-api/README.md)).
- Still open: #300, #321, #324, #223; the module summary format needs @suryaraj09's agreement (#338).
