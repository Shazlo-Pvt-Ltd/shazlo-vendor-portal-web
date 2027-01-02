#!/usr/bin/env bash
# Runs the production stack (deploy/compose.prod.yml) from empty, the way docs/go-live.md says, on
# throwaway passwords and keys, and checks what it promises: /ready in production mode, TLS through
# Caddy, no published database, no /internal route, the proxy's client address, sign-in across both
# services, and a backup restored. Removes its containers and volumes when it ends.
#
#   bash deploy/scripts/smoke-test.sh          (CI: services-ci, production-stack)
#
# The host names end in .internal, for which Caddy signs certificates with its own authority, so
# nothing is asked of the internet. Settings, all optional: SMOKE_PROJECT (shzsmoke), SMOKE_HTTP_PORT
# and SMOKE_HTTPS_PORT (80, 443; bound to 127.0.0.1), SMOKE_EDGE_SUBNET and SMOKE_EDGE_PREFIX,
# SMOKE_WORKDIR, SMOKE_SKIP_BUILD=1 (the images shazlo.local/*:smoke exist already), SMOKE_KEEP=1
# (leave the stack up for a look; remove it yourself with `docker compose -p <project> ... down -v`).
set -euo pipefail
export MSYS_NO_PATHCONV=1

cd "$(dirname "$0")/../.."
project=${SMOKE_PROJECT:-shzsmoke}
http_port=${SMOKE_HTTP_PORT:-80}
https_port=${SMOKE_HTTPS_PORT:-443}
edge=${SMOKE_EDGE_PREFIX:-172.31.250}
work=${SMOKE_WORKDIR:-}
made_work='' # the folder this run made, to be removed with the stack
[[ -n $work ]] || made_work=$(mktemp -d)
work=${work:-$made_work}
mkdir -p "$work/backups"

identity=identity.shazlo.internal
seller=vendor-api.shazlo.internal
admin=vendor-admin-api.shazlo.internal
one=one.shazlo.internal

say() { echo "--- $*"; }
die() {
  echo "smoke-test FAILED: $*" >&2
  exit 1
}
secret() { openssl rand -hex 24; }

cat > "$work/env" <<EOF
RELEASE=smoke
IDENTITY_HOST=$identity
VENDOR_API_HOST=$seller
ADMIN_API_HOST=$admin
SELLER_HOST=seller.shazlo.internal
ONE_HOST=$one
VENDORS_HOST=vendors.shazlo.internal
ACME_EMAIL=smoke@shazlo.internal
POSTGRES_PASSWORD=$(secret)
IDENTITY_OWNER_DB_PASSWORD=$(secret)
IDENTITY_APP_DB_PASSWORD=$(secret)
VENDOR_OWNER_DB_PASSWORD=$(secret)
VENDOR_SELLER_DB_PASSWORD=$(secret)
VENDOR_ADMIN_DB_PASSWORD=$(secret)
VENDOR_WORKER_DB_PASSWORD=$(secret)
VENDOR_RECEIVER_DB_PASSWORD=$(secret)
REDIS_PASSWORD=$(secret)
IDENTITY_RATE_LIMIT_HMAC_KEY=$(secret)
VENDOR_RATE_LIMIT_HMAC_KEY=$(secret)
IDENTITY_JWT_KEYS_DIR=replaced-by-a-volume-below
VENDOR_JWT_KEYS_DIR=replaced-by-a-volume-below
PAYOUT_ENCRYPTION_KEYS='{"smoke":"$(openssl rand -base64 32)"}'
PAYOUT_ENCRYPTION_KID=smoke
SMTP_HOST=mail.shazlo.internal
EMAIL_FROM='Shazlo <no-reply@shazlo.internal>'
BACKUP_DIR=$work/backups
EDGE_SUBNET=$edge.0/24
EDGE_IP_RANGE=$edge.128/25
EDGE_PROXY_IP=$edge.2
EOF

# Only what a throwaway machine needs differently: high ports on request, signing keys in volumes
# (not every laptop's folders keep file modes), and Caddy's own authority trusted by the admin app.
cat > "$work/override.yml" <<EOF
services:
  caddy:
    ports: !override
      - "127.0.0.1:$http_port:80"
      - "127.0.0.1:$https_port:443"
  identity-api:
    volumes: !override ["identity-keys:/run/keys:ro"]
  vendor-api:
    volumes: !override ["vendor-keys:/run/keys:ro"]
  vendor-admin-api:
    environment:
      SSL_CERT_FILE: /smoke-ca/root.crt
    volumes: ["smoke-ca:/smoke-ca:ro"]
volumes:
  identity-keys: { external: true, name: ${project}_identity-keys }
  vendor-keys: { external: true, name: ${project}_vendor-keys }
  smoke-ca: { external: true, name: ${project}_smoke-ca }
EOF

dc() { docker compose -p "$project" -f deploy/compose.prod.yml -f "$work/override.yml" --env-file "$work/env" "$@"; }
job() { dc run --rm -T "$@" < /dev/null; }

cleanup() {
  status=$?
  if [[ $status -ne 0 ]]; then dc --profile events logs --no-color --tail 80 || true; fi
  if [[ ${SMOKE_KEEP:-} == 1 ]]; then exit "$status"; fi
  dc --profile events --profile tools down -v --remove-orphans > /dev/null 2>&1 || true
  docker volume rm "${project}_identity-keys" "${project}_vendor-keys" "${project}_smoke-ca" > /dev/null 2>&1 || true
  # Its passwords, keys and dumps.
  [[ -z $made_work ]] || rm -rf -- "$made_work" || true
  exit "$status"
}
trap cleanup EXIT

say "a missing setting stops Compose, naming it"
grep -v '^REDIS_PASSWORD=' "$work/env" > "$work/env.missing"
if docker compose -p "$project" -f deploy/compose.prod.yml --env-file "$work/env.missing" config -q 2> "$work/missing.txt"; then
  die "compose accepted a file without REDIS_PASSWORD"
fi
grep -q 'REDIS_PASSWORD' "$work/missing.txt" || die "the error does not name REDIS_PASSWORD"

for volume in identity-keys vendor-keys smoke-ca; do docker volume create "${project}_$volume" > /dev/null; done
dc config -q

if [[ ${SMOKE_SKIP_BUILD:-} != 1 ]]; then
  say "building the images"
  dc build identity-api vendor-api
fi

say "databases"
dc up -d --wait postgres redis
if job -e IDENTITY_APP_DB_PASSWORD=short db-setup > "$work/short.txt" 2>&1; then die "db-setup took a short password"; fi
grep -q 'IDENTITY_APP_DB_PASSWORD' "$work/short.txt" || die "db-setup did not name the short password"
job db-setup
job db-setup # safe to run again
job identity-migrate
job identity-grants
job vendor-migrate
job vendor-db-logins

say "signing keys, each service its own"
for service in identity vendor; do
  image=shazlo.local/$service-api:smoke
  docker run --rm --user root -v "${project}_$service-keys:/keys" "$image" sh -c 'chown 10001 /keys && chmod 700 /keys'
  docker run --rm -v "${project}_$service-keys:/keys" "$image" python -m "${service}_api.cli" generate-key --dir /keys > /dev/null
done

say "the apps, and Caddy"
dc up -d --wait
for _ in $(seq 1 30); do
  dc cp caddy:/data/caddy/pki/authorities/local/root.crt "$work/root.crt" > /dev/null 2>&1 && break
  sleep 2
done
[[ -s $work/root.crt ]] || die "Caddy made no certificate authority"
docker run --rm -i --user root -v "${project}_smoke-ca:/smoke-ca" shazlo.local/vendor-api:smoke \
  sh -c 'cat > /smoke-ca/root.crt && chmod 644 /smoke-ca/root.crt' < "$work/root.crt"

# curl to a name on this stack. SMOKE_CURL_OPTS is for a curl that needs telling about revocation.
call() {
  # shellcheck disable=SC2086
  curl -sS --max-time 30 ${SMOKE_CURL_OPTS:-} --cacert "$work/root.crt" \
    --resolve "$identity:$https_port:127.0.0.1" --resolve "$seller:$https_port:127.0.0.1" \
    --resolve "$admin:$https_port:127.0.0.1" --resolve "$identity:$http_port:127.0.0.1" "$@"
}
status() { call -o "$work/answer" -w '%{http_code}' "$@"; }
url() { echo "https://$1:$https_port$2"; }
expect() { # expect <status> <what> <curl arguments...>
  local want=$1 what=$2 got
  shift 2
  got=$(status "$@") || got=unreachable
  [[ $got == "$want" ]] || die "$what: expected $want, got $got"
}
field() { sed -n "s/.*\"$1\":\"\([^\"]*\)\".*/\1/p"; }

say "ready in production mode"
for host in "$identity" "$seller" "$admin"; do
  for _ in $(seq 1 30); do
    [[ $(status "$(url "$host" /health)" 2> /dev/null) == 200 ]] && break
    sleep 2
  done
  expect 200 "$host /health" "$(url "$host" /health)"
  for _ in $(seq 1 15); do
    [[ $(status "$(url "$host" /ready)") == 200 ]] && break
    sleep 3
  done
  expect 200 "$host /ready ($(call "$(url "$host" /ready)"))" "$(url "$host" /ready)"
  expect 404 "$host /docs is off in production" "$(url "$host" /docs)"
done
expect 308 "plain HTTP is sent to HTTPS" "http://$identity:$http_port/health"

say "nothing public answers /internal"
for host in "$identity" "$seller" "$admin"; do
  for path in /internal /internal/v1/events /INTERNAL/v1/events /%69nternal/v1/events //internal/v1/events /v1/../internal/v1/events; do
    got=$(status --path-as-is -X POST -d '{}' "$(url "$host" "$path")")
    [[ $got == 404 ]] || die "$host $path answered $got, not 404"
  done
done

say "only Caddy is published"
for container in $(dc ps -q); do
  name=$(docker inspect -f '{{ index .Config.Labels "com.docker.compose.service" }}' "$container")
  published=$(docker inspect -f '{{ range $port, $bindings := .NetworkSettings.Ports }}{{ range $bindings }}{{ .HostPort }} {{ end }}{{ end }}' "$container")
  [[ $name == caddy || -z ${published// /} ]] || die "$name publishes $published"
done

say "sign-in on identity-api, and its token accepted by the admin app (public keys over Caddy)"
first=$(secret)
password=$(secret)
export SEED_ADMIN_EMAIL=admin@shazlo.internal SEED_ADMIN_PASSWORD=$first
job -e SEED_ADMIN_EMAIL -e SEED_ADMIN_PASSWORD identity-seed > /dev/null
unset SEED_ADMIN_PASSWORD
login() { call -H 'content-type: application/json' -d "{\"email\": \"admin@shazlo.internal\", \"password\": \"$1\"}" "$(url "$identity" /v1/auth/login)"; }
token=$(login "$first" | field access_token)
[[ -n $token ]] || die "the seeded admin could not sign in"
expect 200 "the first password is changed" -H 'content-type: application/json' -H "Authorization: Bearer $token" \
  -d "{\"current_password\": \"$first\", \"new_password\": \"$password\"}" "$(url "$identity" /v1/auth/change-password)"
token=$(login "$password" | field access_token)
module=$(call -H 'content-type: application/json' -H "Authorization: Bearer $token" \
  -d '{"audience": "vendor-api"}' "$(url "$identity" /v1/auth/token)" | field access_token)
[[ -n $module ]] || die "no module token"
expect 200 "the admin app takes the module token" -H "Authorization: Bearer $module" "$(url "$admin" /v1/admin/reviews)"
call -D "$work/headers" -o "$work/answer" -H "Origin: https://$one" -H "Authorization: Bearer $module" "$(url "$admin" /v1/admin/module-summary)"
grep -qi "^access-control-allow-origin: https://$one" "$work/headers" || die "the module summary is not readable by Shazlo One"

say "the rate limiter counts the address Caddy saw, not what a client claims"
limited=no
for n in $(seq 1 30); do
  got=$(status -H 'content-type: application/json' -H "X-Forwarded-For: 203.0.113.$n" \
    -d "{\"email\": \"nobody$n@shazlo.internal\", \"password\": \"wrong-password-123\"}" "$(url "$identity" /v1/auth/login)")
  if [[ $got == 429 ]]; then
    limited=yes
    break
  fi
done
[[ $limited == yes ]] || die "30 sign-ins with 30 made-up addresses were never limited: X-Forwarded-For is believed"
# Another client, on another address, is not caught by this one's limit: Caddy's header is believed.
docker run --rm -i --network "${project}_edge" -v "${project}_smoke-ca:/smoke-ca:ro" shazlo.local/vendor-api:smoke \
  python - "$identity" <<'PY' || die "a second client shares the first one's rate limit: the proxy is not trusted"
import json, ssl, sys, urllib.error, urllib.request

body = json.dumps({"email": "second@shazlo.internal", "password": "wrong-password-123"}).encode()
request = urllib.request.Request(
    f"https://{sys.argv[1]}/v1/auth/login", data=body, headers={"content-type": "application/json"}
)
try:
    urllib.request.urlopen(request, context=ssl.create_default_context(cafile="/smoke-ca/root.crt"))
except urllib.error.HTTPError as error:
    if error.code != 401:
        raise SystemExit(f"the second client got {error.code}, not 401")
PY

say "request size limit at the proxy"
head -c 1600000 /dev/zero | tr '\0' a > "$work/big"
expect 413 "a 1.6 MB body to identity-api" -H 'content-type: application/json' --data-binary "@$work/big" "$(url "$identity" /v1/auth/login)"

say "events app: does not start without Core's secret, is ready with it, and is not published"
if dc --profile events up -d --wait vendor-events-api > /dev/null 2>&1; then die "the events app started without INTERNAL_HMAC_SECRET_INBOUND"; fi
echo "INTERNAL_HMAC_SECRET_INBOUND=$(secret)" >> "$work/env"
dc --profile events up -d --wait vendor-events-api
dc --profile events exec -T vendor-events-api python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8005/ready')" < /dev/null
[[ -z $(docker port "$(dc --profile events ps -q vendor-events-api)") ]] || die "the events app is published"

say "backup, and both databases restored"
job backup
identity_dump=$(cd "$work/backups" && ls identity-*.dump)
vendor_dump=$(cd "$work/backups" && ls vendor-*.dump)
if job -e CONFIRM=identity restore identity "/backups/$identity_dump" > "$work/busy.txt" 2>&1; then die "restore ran while the apps were connected"; fi
grep -q 'stop the apps first' "$work/busy.txt" || die "restore did not say to stop the apps: $(cat "$work/busy.txt")"
dc --profile events stop identity-api vendor-api vendor-admin-api vendor-worker vendor-events-api
if job restore identity "/backups/$identity_dump" > /dev/null 2>&1; then die "restore ran without CONFIRM"; fi
if job -e CONFIRM=identity restore identity "/backups/$vendor_dump" > /dev/null 2>&1; then die "restore put the vendor dump into identity"; fi
job -e CONFIRM=identity restore identity "/backups/$identity_dump"
job -e CONFIRM=vendor restore vendor "/backups/$vendor_dump"
# Before db-setup runs again: the restored database is no more open than the one it replaced.
may=$(dc exec -T postgres psql -U postgres -d postgres -tAc "SELECT has_database_privilege('vendor_owner', 'identity', 'CONNECT')" < /dev/null)
[[ $may == f ]] || die "after the restore, another service's login may connect to identity"
job db-setup
dc up -d --wait
for host in "$identity" "$seller" "$admin"; do
  for _ in $(seq 1 20); do
    [[ $(status "$(url "$host" /ready)" 2> /dev/null) == 200 ]] && break
    sleep 3
  done
  expect 200 "$host /ready after the restore" "$(url "$host" /ready)"
done
# The restored admin signs in with the password set before the backup. (The limit above is per
# address and lasts a minute.)
for _ in $(seq 1 25); do
  token=$(login "$password" | field access_token)
  [[ -n $token ]] && break
  sleep 5
done
[[ -n $token ]] || die "the restored admin cannot sign in"

say "the production stack works"
