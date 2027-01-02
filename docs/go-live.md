# Going live

Checked against `main` on 1 January 2027. The production stack ([`deploy/`](../deploy/compose.prod.yml)) is run from empty on throwaway keys by [`deploy/scripts/smoke-test.sh`](../deploy/scripts/smoke-test.sh) (CI: `services-ci`, `production-stack`), which follows steps 3 to 7 below, restores a backup and checks the properties this page claims. **Nothing has been deployed**: no server, DNS record, certificate authority, mail provider, Cloudinary account or Vercel project was touched. Anything marked **not verified** could not be checked from the repository.

Razorpay and online payments are out of scope for this launch.

## The shape

One virtual machine runs the backend with Docker Compose; the three sites are on Vercel ([decision](decisions/launch-and-business.md), #444).

| Address | What answers it | Where |
|---|---|---|
| `identity.shazlo.store` | identity-api | the VM |
| `vendor-api.shazlo.store` | vendor-api, seller app | the VM |
| `vendor-admin-api.shazlo.store` | vendor-api, admin app | the VM |
| `seller.shazlo.store` | seller portal (`apps/vendor-portal`) | Vercel |
| `one.shazlo.store` | Shazlo One (`apps/shazlo-one`) | Vercel |
| `vendors.shazlo.store` | the Vendors module (`apps/vendor-admin`) | Vercel |

On the VM, only Caddy is published (ports 80 and 443). It gets the certificates and answers 404 for `/internal`. Postgres 16 and Redis 7 are on a network with no way in or out. The worker publishes to the central app once that is switched on; the events app (Core's orders) is off until you start it, and is never published.

## Do first

1. **Create new MongoDB Atlas and Cloudinary credentials** ([#286](https://github.com/Shazlo-Pvt-Ltd/shazlo-vendor-portal-web/issues/286), [#348](https://github.com/Shazlo-Pvt-Ltd/shazlo-vendor-portal-web/issues/348)). The steps and the status are in #286. Do not reuse old values for the new services.

## 1. What is ready

| Piece | Ready | Still lacks |
|---|---|---|
| Seller portal (`apps/vendor-portal`) | Screens built; sign-up, brand page and store details on real routes; production headers written for the names above | A Vercel project with these settings (step 10) |
| Shazlo One and its Vendors module (`apps/shazlo-one`, `apps/vendor-admin`) | Built on real routes; production module registry committed (`apps/shazlo-one/registry/production.json`) | The same |
| identity-api | Built, in the production stack | Settings only. No Microsoft single sign-on (#402) |
| vendor-api: seller app, admin app, worker, events app | Built, in the production stack | Settings only |
| Publishing to the central app | Outbox, worker and reconciliation built, tested against `central-stub` | The central app's receiver and sign-off ([ADR 0003](adr/0003-central-app-publishing-contract.md), #179) |
| Backups | `deploy/scripts/backup.sh` and `restore.sh`, tried by the smoke test | Somewhere off the VM to copy the dumps to, and the copying (step 8) |
| Legacy `app/` and `backend/` | Stay as they are | New credentials (step 1 of "Do first"); the `backend/` settings in step 9. Moving old brands and products to Postgres (roadmap Phase 8) is not built |

No GitHub workflow deploys anything. GitHub lists Vercel deployments from October 2026; which projects are connected today is **not verified**.

## 2. Decide or provide before deploying

| What | Who | Notes |
|---|---|---|
| Create new credentials | Owner of the Atlas, Cloudinary and Render accounts (Naman to confirm who) | Steps in #286 |
| The VM, and its monthly spend | Naman | Which provider (or the Azure VM) is not chosen. Linux, Docker Engine with Compose 2.24 or later. 2 vCPU and 4 GB of memory is a starting guess, **not load-tested** |
| Control of the domain's DNS | Naman | The six names are approved (#350). Step 1 |
| Email provider (SMTP) and sender address | Naman | `starttls` or `ssl`. **Blocks the launch:** the [30 December answer](decisions/answers-2026-12-30.md) (A6) puts email "much later", but the vendor apps refuse to start in production without an SMTP server, and sign-up, password reset and invites cannot work without one |
| Cloudinary account and keys | Naman | Without them product and brand images cannot be uploaded |
| Where the backups go | Naman | Object storage away from the VM (step 8) |
| Who holds each secret, and who restarts it when it fails | Naman to name both | Keep `deploy/.env` and the key folders in a secret store too |
| First super admin's email and password | Naman | Step 6 |
| Central app address, key id and shared secret | Central app's owner, with Naman | Can wait: events queue until publishing is on |
| Admin settings on GitHub (#422, #349) | A repository admin | Dependabot alerts, branch rules. Secret scanning and push protection are listed in #286 |

## 3. Deploy steps

Steps 1 to 8 are on the VM, from the repository root, as a user who may run Docker. Every `docker compose` command takes `-f deploy/compose.prod.yml`, so define it once:

```sh
dc() { docker compose -f deploy/compose.prod.yml "$@"; }
```

### Step 1: the machine and the names

1. Create the VM, install Docker Engine and the Compose plugin (`docker compose version`: 2.24 or later), and turn on the provider's automatic security updates.
2. Point A records for `identity`, `vendor-api` and `vendor-admin-api.shazlo.store` at the VM. Add no AAAA record: the stack listens on IPv4 only, because Docker would hand every IPv6 client to Caddy under one address, and they would share one sign-in limit.
3. In the provider's firewall allow 80/tcp, 443/tcp and 443/udp from anywhere, SSH from you only, and nothing else. Docker publishes ports past a host firewall such as `ufw`, so use the provider's.

### Step 2: the code and the settings file

```sh
git clone https://github.com/Shazlo-Pvt-Ltd/shazlo-vendor-portal-web.git && cd shazlo-vendor-portal-web
cp deploy/.env.example deploy/.env && chmod 600 deploy/.env
```

`deploy/.env` is git-ignored and lists every setting with what it is. Fill in the passwords and rate-limit keys now (`openssl rand -hex 24`, each different), `ACME_EMAIL`, the mail settings, the Cloudinary keys and `BACKUP_DIR` (a folder you create, for example `/srv/shazlo/backups`). Set `RELEASE` to `git rev-parse --short HEAD`.

### Step 3: build the images and make the keys

```sh
export RELEASE=$(git rev-parse --short HEAD)
docker build -f services/identity-api/Dockerfile -t shazlo.local/identity-api:$RELEASE .
docker build -f services/vendor-api/Dockerfile -t shazlo.local/vendor-api:$RELEASE .
```

Each service gets its own signing key, in its own folder, readable by the containers' user (uid 10001) and nobody else:

```sh
sudo install -d -m 700 -o 10001 -g 10001 /srv/shazlo/keys/identity /srv/shazlo/keys/vendor
docker run --rm -v /srv/shazlo/keys/identity:/keys shazlo.local/identity-api:$RELEASE python -m identity_api.cli generate-key --dir /keys
docker run --rm -v /srv/shazlo/keys/vendor:/keys shazlo.local/vendor-api:$RELEASE python -m vendor_api.cli generate-key --dir /keys
docker run --rm shazlo.local/vendor-api:$RELEASE python -m vendor_api.cli generate-payout-key
```

In `deploy/.env`, set `IDENTITY_JWT_KEYS_DIR` and `VENDOR_JWT_KEYS_DIR` to those two folders, and `PAYOUT_ENCRYPTION_KEYS` (in single quotes) and `PAYOUT_ENCRYPTION_KID` to what the last command printed. Copy the payout key and both signing keys to your secret store: without the payout key, saved payout numbers cannot be opened again. Then check nothing is missing; this prints nothing when the file is complete and names the setting when it is not:

```sh
dc config -q
```

See [key rotation](runbooks/jwt-key-rotation.md) for changing a signing key later.

### Step 4: databases and logins

```sh
dc up -d --wait postgres redis
dc run --rm db-setup           # the two databases, their owners, identity-api's login
dc run --rm identity-migrate
dc run --rm identity-grants    # services/identity-api/app_login.sql
dc run --rm vendor-migrate
dc run --rm vendor-db-logins   # the four vendor processes' own logins (ADR 0011)
```

All are safe to run again. On an upgrade, take a backup (step 8) first, then run the two migrations, `identity-grants` and `vendor-db-logins` again before step 5.

Each running service logs in as its own limited user; the owners are used only by the commands above. With `ENV=prod`, `/ready` on identity-api fails while its login has rights on the server, and on the vendor apps while a process has the wrong login.

### Step 5: start

```sh
dc up -d --wait
```

Compose sets `ENV=prod` on every process, runs each with no Linux capabilities, no way to gain rights and a read-only filesystem, and trusts `X-Forwarded-For` only from Caddy's address. Caddy asks for the certificates on first start, so step 1's DNS and ports must be in place (`dc logs caddy` says why if not). Put no other proxy or CDN in front without changing `TRUSTED_PROXIES` and [`deploy/Caddyfile`](../deploy/Caddyfile) together.

**Orders from Core** (only when Core sends them): set `INTERNAL_HMAC_SECRET_INBOUND` in `deploy/.env`, run `dc --profile events up -d --wait`, and give Core a private route to `vendor-events-api:8005` (the Compose network `core`). Never publish it.

### Step 6: first super admin

```sh
export SEED_ADMIN_EMAIL=you@example.com
read -rs SEED_ADMIN_PASSWORD && export SEED_ADMIN_PASSWORD    # at least 12 characters
dc run --rm -e SEED_ADMIN_EMAIL -e SEED_ADMIN_PASSWORD identity-seed
unset SEED_ADMIN_PASSWORD
```

The command prints an `identity_api.audit` line for the admin it creates; keep it. The password must be changed at the first sign-in. Do not run `seed-dev` in production (it refuses).

### Step 7: check the backend

```sh
for host in identity vendor-api vendor-admin-api; do curl -fsS https://$host.shazlo.store/ready; echo; done
curl -s -o /dev/null -w '%{http_code}\n' https://vendor-api.shazlo.store/internal/v1/events   # 404
dc logs vendor-worker | tail -5    # "publisher started", or that CENTRAL_PUBLISHING_ENABLED is off
```

`/ready` on the vendor apps also checks that both have the same `REDIS_URL` and `OUTBOX_EVENTS_ENABLED`, so look once both have started.

### Step 8: backups

```sh
dc run --rm -T backup    # identity-<time>.dump and vendor-<time>.dump in BACKUP_DIR
```

Each dump is read back before it is kept; dumps older than `BACKUP_KEEP_DAYS` (14) are deleted only after new ones are written. Run it nightly from cron, for example:

```
15 2 * * * cd /srv/shazlo/shazlo-vendor-portal-web && docker compose -f deploy/compose.prod.yml run --rm -T backup >> /var/log/shazlo-backup.log 2>&1
```

**Copy them off the VM.** That is not set up here, because where they go is not decided: once it is, add the copy to root's cron (the dumps are root's and readable by root only), encrypt them there (they hold personal data and password hashes), and set the storage's own retention. Nothing alerts you when a backup fails, so read the log.

**Restore** (try it once before launch, and again now and then):

```sh
dc stop identity-api vendor-api vendor-admin-api vendor-worker vendor-events-api
dc run --rm -e CONFIRM=identity restore identity /backups/identity-<time>.dump
dc run --rm -e CONFIRM=vendor restore vendor /backups/vendor-<time>.dump
dc run --rm db-setup
dc up -d --wait                # add --profile events if you run the events app
```

The dump goes into a new database that takes the old one's name only if all of it went in; the replaced one is kept as `<database>_before_<time>`. Drop it (`dc exec postgres dropdb -U postgres <name>`) once you are sure. On a new machine, do steps 1 to 4 first, with the same keys, then restore. Redis is not in the backup: everyone signs in again. After restoring the vendor database, see "Resyncing" in the [publishing runbook](runbooks/central-publishing.md).

### Step 9: legacy backend and marketing site (already hosted)

After rotating, update `MONGODB_URI` and the `CLOUDINARY_*` values, set `TRUST_PROXY` and `CORS_ORIGIN` (every address the site is served from, `https://shazlo.store` and `https://www.shazlo.store` included), and keep `LEGACY_ADMIN_ENABLED` unset. The service does not start without the first two, or with the third on. See [backend/README.md](../backend/README.md).

`app/` shows a page on its own `seller.*` subdomain that links to the portal. **`seller.shazlo.store` is now the portal itself:** if the `app/` project holds that name on Vercel, move it to the portal's project. The link defaults to `https://seller.shazlo.store` (`VITE_PORTAL_URL` changes it).

### Step 10: the three front ends (Vercel)

Each is built with `npm run build` in its folder (the repository is an npm workspace; Node versions are in `package.json`). Add each site's name to its project, and the DNS records Vercel asks for. The projects' settings are not in the repository (**not verified**).

| Project | Setting | Value | Without it |
|---|---|---|---|
| `apps/vendor-portal` | `VITE_VENDOR_API_URL` | `https://vendor-api.shazlo.store` | Build fails on Vercel |
| `apps/vendor-portal` | `VITE_MOCK_API` | Leave unset or `off` | `on` shows demo data |
| `apps/shazlo-one` | `VITE_IDENTITY_API_URL` | `https://identity.shazlo.store` | Build fails |
| `apps/shazlo-one` | `VITE_SHELL_REGISTRY` | `registry/production.json` | Build fails |
| `apps/vendor-admin` | `VITE_SHELL_ORIGIN` | `https://one.shazlo.store` | Build fails |
| `apps/vendor-admin` | `VITE_VENDOR_API_URL` | `https://vendor-admin-api.shazlo.store` (the **admin** app, not the seller app) | Build fails |

Do not point a Vercel preview deployment at these APIs: their CORS lists hold only the production names.

**Check the security header after the first deploy.** The committed `vercel.json` files hold the policy for the names above, and the Vercel build writes it again from the settings; whether Vercel applies a file changed during the build is **not verified**. Open each site and look at the `Content-Security-Policy` response header: it must name the addresses above and nothing else of yours. With other names, write the files (`VERCEL=1 node scripts/write-vercel-headers.mjs` in the app's folder, with the settings above) and commit them.

## 4. After deploying

### Checks

1. Step 7's commands pass, from somewhere other than the VM. From there too, a port scan of the VM shows 22 (from your address), 80 and 443 only.
2. Sign in to Shazlo One as the super admin, change the password, open Vendors. Reload: you stay signed in.
3. Sign up as a test vendor in the portal, follow the email link, sign in and reload. Approve the vendor in Shazlo One.
4. One product from draft to published: save store details, create a product with a photo, submit it, approve it in the review queue, and see it approved in the portal. In Vendors, Publishing, its event is pending (publishing off) or sent.
5. A backup has run and been copied off the VM, and one has been restored.

### Upgrading and rolling back

- **Upgrade:** back up (step 8), `git pull`, set `RELEASE`, build the two images (step 3), run step 4, then step 5. The front ends deploy from Vercel.
- **Code:** set `RELEASE` back to the last one (its images are still on the machine; do not prune them) and `dc up -d --wait`; redeploy the previous front-end builds. Whether older code runs on a newer database is **not verified**, so test it before relying on it.
- **Database:** restore the backup you took before the migration rather than downgrade. `alembic downgrade` drops columns and tables with their data. For example, vendor-api `0019` drops the brand page's `based_in` and the price-rule acceptance and fills empty sign-up fields with placeholders; `0011` drops store details, commissions and size charts; `0008` drops the outbox; `downgrade base` removes everything in both services. `0020` drops product colours, stock and photo slots, and the photos past the tenth. `0021` changes only checks: undoing it loses no data but weakens the freeze on submitted products. `0022` lets the outbox hold commission events; undoing it deletes those events and the dates the rates were agreed.
- **Publishing:** set `CENTRAL_PUBLISHING_ENABLED=false` and `dc up -d --wait vendor-worker`; events keep queueing.

### Commission rules

The highest rate and its decimals are rows in the database (#351). To change them, as the owner of the tables:

```sh
dc run --rm vendor-migrate python -m vendor_api.cli set-commission-rules --max-percent 40 --decimals 2
```

## 5. Known limits at launch

- No online payments, orders, statements or payouts to vendors (payout details are only stored).
- One machine: when it is down, the APIs are down. Nothing watches it or alerts anyone; add the provider's uptime check on the three `/health` addresses at least.
- The central app has not signed off the contract; until it receives events, approved content reaches no shoppers through it (#179).
- Bulk import creates drafts without photos.
- A resubmitted product is not compared with the version that was sent back; the reviewer reads the send-back reason in the review history (#351).
- Images that were signed but never registered are not cleaned up ([vendor-api README](../services/vendor-api/README.md)).
- One database login serves every vendor: the database does not separate one vendor's rows from another's (the application does).
- A module token already issued lives up to 5 minutes after an admin is deactivated ([identity-api README](../services/identity-api/README.md)).
- The module summary format needs @suryaraj09's agreement (#338).

## 6. Settings reference

What each process reads. The production stack sets these from `deploy/.env`; another host must set them itself, and run each container with `--cap-drop ALL --security-opt no-new-privileges --read-only --tmpfs /tmp:size=64m,mode=1777` behind an HTTPS proxy with the limits below. A service stops with an error without each setting marked "Does not start".

**A hosted database** (anywhere but the same machine or private network) must be reached over verified TLS: with `ENV=prod` every process refuses a `DATABASE_URL` without `?sslmode=verify-full&sslrootcert=<CA file>` (the CA certificate your Postgres host gives you, mounted into the container and readable by uid 10001; for a public CA, the image's own `/etc/ssl/certs/ca-certificates.crt`; `sslrootcert=system` is not supported). The apps, `/ready` and the migrations all read these two parameters, or `PGSSLMODE` and `PGSSLROOTCERT`. Use the same ending for the owner's URL: the migration and CLI commands run without `ENV`, so nothing checks it for you. The certificate of a hosted database is **not verified**. On the same machine or a private network, `DATABASE_ALLOW_PRIVATE_WITHOUT_TLS=true` instead accepts a Unix socket, localhost, a private address or a private network's own host name (no dot, or ending in `.internal`), and nothing else. There, create `identity_app` with `\password` (it sends only the hash) and run `app_login.sql` as the owner; never give a service the admin login a provider hands out.

| Process | Image and command | Port |
|---|---|---|
| identity-api | `identity-api` (default command) | 8001 |
| Seller app | `vendor-api` (default command) | 8002 |
| Admin app | `vendor-api`, `uvicorn vendor_api.admin_main:app --host 0.0.0.0 --port 8004 --no-proxy-headers`; healthcheck on 8004 | 8004 |
| Worker | `vendor-api`, `python -m vendor_api.worker`; no healthcheck; allow 45 seconds to stop | none |
| Events app (when Core sends orders) | `vendor-api`, `uvicorn vendor_api.events_main:app --host 0.0.0.0 --port 8005 --no-proxy-headers`; set `INTERNAL_HMAC_KEY_ID_INBOUND` if Core's key id is not `k1`; **private network only, never behind a public hostname** | 8005 |

| Proxy limit | Value |
|---|---|
| Request body | 1 MB; on the seller app 3 MB, to let product files through (`IMPORT_MAX_BYTES`, default 2 MB) |
| Time for a request to arrive | 30 seconds for the headers, 120 for the body |
| Open connections per client | A limit that fits your traffic (Caddy sets none) |

**identity-api**

| Setting | What it is | Example | Without it |
|---|---|---|---|
| `ENV` | `prod` | `prod` | Does not start |
| `DATABASE_URL` | The `identity_app` login | `postgresql://identity_app:<password>@db.example.com:5432/identity?sslmode=verify-full&sslrootcert=/run/db-ca.pem` | Does not start; with a superuser or provider admin login `/ready` fails |
| `REDIS_URL` | Sessions and rate limits | `rediss://:<password>@redis.example.com:6379/0` | Does not start |
| `JWT_ISSUER` | Its own public https address | `https://identity.shazlo.store` | Does not start |
| `JWT_KEYS` or `JWT_KEYS_DIR` | Its signing key(s) | `/run/keys` | Does not start |
| `JWT_SIGNING_KID` | Which key signs | `<kid>` | Needed only with more than one key |
| `RATE_LIMIT_HMAC_KEY` | 32+ random characters | `<random>` | Does not start |
| `CORS_ALLOWED_ORIGINS` | Shazlo One's address | `https://one.shazlo.store` | Does not start (the default is localhost) |
| `TRUSTED_PROXIES` | Your proxy's own network, at most a `/8` (IPv6: `/7`); wider does not start | `172.31.250.2/32` | All users share one rate limit |

**Seller app**

| Setting | What it is | Example | Without it |
|---|---|---|---|
| `ENV` | `prod` | `prod` | Does not start |
| `DATABASE_URL` | The `vendor_seller_app` login | `postgresql://vendor_seller_app:<password>@db.example.com:5432/vendor?sslmode=verify-full&sslrootcert=/run/db-ca.pem` | Does not start; with another login `/ready` fails |
| `REDIS_URL` | **Same value as the admin app** | `rediss://:<password>@redis.example.com:6379/1` | Does not start; if different, suspending a vendor ends no session |
| `JWT_ISSUER` | Its own public https address | `https://vendor-api.shazlo.store` | Does not start |
| `JWT_KEYS` or `JWT_KEYS_DIR` | Its own key, never identity-api's | `/run/keys` | Does not start |
| `JWT_SIGNING_KID` | Which key signs | `<kid>` | Needed only with more than one key |
| `PAYOUT_ENCRYPTION_KEYS` | Keys that seal payout numbers | `{"<kid>": "<base64 key>"}` | Does not start |
| `PAYOUT_ENCRYPTION_KID` | The key in use | `<kid>` | Does not start |
| `RATE_LIMIT_HMAC_KEY` | 32+ random characters, not identity-api's | `<random>` | Does not start |
| `CORS_ALLOWED_ORIGINS` | The portal's address | `https://seller.shazlo.store` | Does not start (the default is localhost) |
| `EMAIL_BACKEND` | `smtp` | `smtp` | Does not start |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURITY` | Mail server; port defaults to `587`, security to `starttls` | `smtp.example.com` | Does not start without the host |
| `SMTP_USER`, `SMTP_PASSWORD` | Mail login, both or neither | `<user>` | Mail may be refused |
| `EMAIL_FROM` | Sender | `Shazlo <no-reply@example.com>` | A default address is used; the provider may refuse it |
| `PORTAL_BASE_URL` | Where email links point | `https://seller.shazlo.store` | Does not start |
| `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`, `CLOUDINARY_API_SECRET` | Image uploads, all or none | `<value>` | Uploads answer 503 |
| `CLOUDINARY_ROOT_FOLDER` | A folder for this environment | `shazlo-prod` | `shazlo` |
| `TRUSTED_PROXIES` | Your proxy's own network, at most a `/8` (IPv6: `/7`); wider does not start | `172.31.250.2/32` | All users share one rate limit |

**Admin app**

| Setting | What it is | Example | Without it |
|---|---|---|---|
| `ENV` | `prod` | `prod` | Does not start |
| `DATABASE_URL` | The `vendor_admin_app` login | `postgresql://vendor_admin_app:<password>@db.example.com:5432/vendor?sslmode=verify-full&sslrootcert=/run/db-ca.pem` | Does not start; with another login `/ready` fails |
| `REDIS_URL` | **Same as the seller app** | `rediss://:<password>@redis.example.com:6379/1` | See the seller app |
| `IDENTITY_JWKS_URL` | identity-api's public keys | `https://identity.shazlo.store/.well-known/jwks.json` | Does not start |
| `IDENTITY_ISSUER` | identity-api's `JWT_ISSUER`, exactly | `https://identity.shazlo.store` | Does not start; if different, admins get 401 |
| `JWT_ISSUER` | The seller app's value | `https://vendor-api.shazlo.store` | Does not start |
| `ADMIN_CORS_ALLOWED_ORIGINS` | The Vendors module **and** Shazlo One | `https://vendors.shazlo.store,https://one.shazlo.store` | Does not start (the default is plain http) |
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

The events app needs `INTERNAL_HMAC_SECRET_INBOUND` (32+ characters, agreed with Core), a `DATABASE_URL` with the `vendor_receiver_app` login, and the seller app's `REDIS_URL`, `JWT_ISSUER`, SMTP and `PORTAL_BASE_URL` settings.

`OUTBOX_EVENTS_ENABLED` defaults to `true`. Leave it on, and the same on both web apps. More on publishing: [runbook](runbooks/central-publishing.md).
