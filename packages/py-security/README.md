# shazlo-security

Security code that identity-api and vendor-api share instead of copying (ADR 0010): password hashing, rate limiting, client-IP detection, the check on a production database URL, reading the refresh cookie, refresh-token sessions, the signing key ring and token issuer, request body limits, response headers, log redaction, settings checks, and (for ADR 0003) request signing, which `central-stub` also uses. Import name: `shazlo_security`. It imports nothing from a service (a test fails if it does): a service passes in its configuration and maps the exceptions raised here to its own HTTP errors.

## Install (path dependency)

Like `shazlo-auth`, it is not published and the name is not ours on PyPI, so a service must **not** list it in its `pyproject.toml`. Put the path in `requirements-shared.txt` and install that first:

```text
--config-settings editable_mode=compat -e ../../packages/py-security
```

Keep the option **before** `-e` (as in `py-auth`): Dependabot reads the text after `-e` as the path.

```sh
pip install --require-hashes -r requirements-dev.txt
pip install --no-deps -r requirements-shared.txt
pip install --no-deps -e .
```

In Docker, build from the repository root, copy `packages/py-security` and add it to the `pip wheel` command (see `services/identity-api/Dockerfile`).

## Passwords (`shazlo_security.passwords`)

- `PasswordConfig(time_cost, memory_cost_kib, parallelism)`: Argon2id cost. Defaults are the OWASP baseline; raising them rehashes on the next successful login.
- `PasswordService(config)`: `hash`, and `verify_login(stored_hash | None, password)` which returns `PasswordCheck(ok, new_hash)`. An unknown account still pays for a full verification. The CPU-heavy calls run in a thread.
- `check_password(password, email=..., min_length=...)` raises `PasswordPolicyError`; `MAX_PASSWORD_LENGTH` is 128. Besides the length it refuses the email address, a common password (`common_passwords.txt`, about 5,300 entries of 12 characters or more, matched in any letter case and without symbols at either end, and read once at import), one with no letter or digit (of any script) or fewer than 4 different characters (letter case aside), and one that is only a very common word, the email's local part or Shazlo's name with digits or symbols, however it is separated; a longer phrase that contains such a word is fine. Call it when a password is set, never at login. The list is package data: a new data file must be named in `pyproject.toml`, or the wheel in the service images lacks it. Its source and license are at the top of the file.

## Cookies (`shazlo_security.cookies`)

`read_cookie(header_lines, name)` returns the value of the cookie with exactly that name, or `None` if it is missing or was sent with two different values. Use it, not Starlette's `request.cookies`, for a `__Host-` cookie: Starlette trims non-ASCII whitespace that browsers count as part of the name, and so would accept a cookie that another host set.

## Rate limiting (`shazlo_security.rate_limit`)

- `RedisRateLimiter(redis, prefix)`: fixed-window counters. The key **prefix is required** (identity-api uses `identity:rl:`, vendor-api `vendor:rl:`), so two services on one Redis never see each other's counters.
- `RateLimitGuard(limiter, RateLimitConfig(hmac_key, fail_closed))`: `check(endpoint, [Check(scope, subject, RateRule(limit, window_seconds))])` hits every counter and raises `RateLimited(retry_after)` if any is over. Subjects are hashed with the HMAC key, so Redis holds no emails or IPs. If Redis is down, endpoints in `fail_closed` raise `RateLimiterUnavailable`; the others skip the limit and log a warning. `reset` never raises.
- The service maps `RateLimited` to `429` with `Retry-After` and `RateLimiterUnavailable` to `503`.

## Refresh tokens (`shazlo_security.refresh_tokens`)

`RefreshTokenStore(redis, RefreshTokenConfig(prefix, token_ttl, family_max_ttl, reuse_grace_seconds))` keeps sessions as token families in Redis. The **prefix is required**. Subjects are plain UUIDs (an admin, a vendor user); the store knows nothing else about them. Only SHA-256 hashes of tokens are stored.

- `generation(subject)`, then `start_family(subject, generation)` at login. If `revoke_all` ran in between (a password change raced the login), `StaleSessionError` is raised.
- `start_family(..., subject_version=n)` keeps a number of the caller's with the family, and `rotate` returns it (`Rotation.subject_version`; 0 if none was given). A caller that moves the number on in its own database when it ends a subject's sessions, and compares on refresh, is safe even if `revoke_all` fails after the commit (identity-api, #383).
- `rotate(token)` exchanges a token for the next one in its family, atomically (Lua). A token that was already used revokes the whole family and raises `InvalidRefreshTokenError`, unless it was used less than `reuse_grace_seconds` ago: then `RefreshConflictError` is raised and nothing is revoked (a second tab).
- `revoke_by_token`, `revoke_family`, `revoke_all(subject)` (also bumps the subject's generation) and `family_id_of(token)` (for rate limits).
- `is_live(family_id)`: the family is not revoked, not past its hard limit and of the subject's current generation. A caller that rotated a token and then read something else the new session depends on asks it afterwards, to catch a revocation that ran in between (identity-api's refresh).

Redis key layout, each key starting with the prefix (for example `identity:`):

| Key | Holds |
| --- | --- |
| `<prefix>rf:<family>` | hash `{subject_id, expires_at, generation, subject_version}`: the family and its hard limit |
| `<prefix>ra:<subject>` | set of the subject's family IDs, so every session can be ended at once |
| `<prefix>rg:<subject>` | the subject's session generation |
| `<prefix>rt:<hash>` | the family a token belongs to; lives as long as the token |
| `<prefix>rtu:<hash>` | when the token was used (Unix seconds), written once by the rotation |

Cookie names are the service's business, and must differ per service: identity-api uses `__Host-identity_refresh`, vendor-api `__Host-vendor_refresh` (without the prefix when `COOKIE_SECURE=false`; [ADR 0009](../../docs/adr/0009-auth-model.md)).

## Keys and tokens (`shazlo_security.keys`, `shazlo_security.tokens`)

- `KeyRingConfig(keys_dir, keys_json, signing_kid)` and `load_keyring(config)` build a `KeyRing`: RSA keys of at least 2048 bits from `<kid>.pem` files and/or a JSON object, one of them signing and the others published only (rotation). Private key files must not be readable by other users. `KeyRing.jwks()` is built from public keys only. `generate_private_key`, `new_kid` and `write_new_key` are what a service's `generate-key` command calls.
- `TokenIssuer(issuer, keyring, access_ttl_seconds=...)` signs RS256 access tokens (one audience, ids and roles only). `extra_claims={"vendor_id": ...}` adds claims of the service's own; a claim the issuer sets itself (`iss`, `sub`, `aud`, `exp`, `iat`, `jti`, `roles`, ...) cannot be replaced. Verify with `packages/py-auth`, which returns the extra claims and can require them.

## Client IP (`shazlo_security.client_ip`)

`client_ip(peer, forwarded_for, trusted_networks)` believes `X-Forwarded-For` only when the TCP peer is a trusted proxy, reading it from the right. `rate_limit_subject(ip, ipv6_prefix)` counts IPv6 clients per network. `parse_networks(cidrs)` builds the trusted list.

## Requests and answers (`shazlo_security.asgi`)

Plain ASGI middleware for a service's apps:

- `BodyLimitMiddleware(limits=..., default=64 KiB)` refuses a request body that is too large (`413 content_too_large`) or takes too long to arrive (`408 request_timeout`, 30 seconds) on **every** path, before anything parses it or checks a token. `limits` names the paths that need more; `None` is for a route that streams its body under a limit of its own, and its entry names the method too (`"POST /files"`), so no other method on that path is exempt (only the time is limited, to 120 seconds). An answer sent before the whole body is in closes the connection, after reading and dropping what still arrives for at most 5 seconds. Add it first, so it runs inside CORS and the request ID.
- `SecurityHeadersMiddleware(production=...)` adds `X-Content-Type-Options`, `Referrer-Policy`, `Content-Security-Policy` and, in production, `Strict-Transport-Security` to every answer. An answer sent outside the middleware (an unhandled error's) takes them from `security_headers(production=...)`.

## Logs (`shazlo_security.log_safety`)

`format_exception(error)` is the traceback for a log line, with causes and group members, but without the messages of database errors, which can quote a whole row: those are logged as their type, SQLSTATE, table, column and constraint. An error that a database error came from (a driver's codec quotes the value it cannot encode), or whose message or notes repeat a line of the message or notes of either, is logged as its type and stack only. A line shorter than 8 characters counts only as whole words, and the SQL statement in SQLAlchemy's message does not count. A message that repeats just part of such a line is not recognised, so never build one from a database error.

## Settings (`shazlo_security.settings_checks`)

`exact_origins`, `public_https_origins` and `check_proxy_networks`: what both services ask of `CORS_ALLOWED_ORIGINS` and `TRUSTED_PROXIES`.

## Database URL (`shazlo_security.postgres_url`)

`check_database_tls(url, allow_private_without_tls=...)` raises `DatabaseTlsError` unless the URL (or `PGSSLMODE`) says `sslmode=verify-full`. With the opt-out it also accepts a URL whose every host is a Unix socket, localhost, a private address or a private network's own name. Both services call it when `ENV=prod`. The message never repeats the URL.

## Tests

```sh
cd packages/py-security
pip install --require-hashes -r requirements-dev.txt && pip install --no-deps -e .
ruff check . && ruff format --check . && mypy && pytest
```

No Redis is needed: the tests use `fakeredis`.

`requirements-dev.txt` pins every third-party package to one version with its hashes; `pyproject.toml` keeps the ranges. The services' locks hold this package's dependencies too, so after changing them run `pip install uv && bash .github/scripts/lock-python.sh` from the repository root, which updates every lock, and commit the result with the change.

## Request signing (`shazlo_security.signing`)

HMAC signing for server-to-server requests (ADR 0003). `RequestSigner(SigningKey(key_id, secret)).headers(method, target, body)` returns `X-Shazlo-Key-Id`, `X-Shazlo-Timestamp` and `X-Shazlo-Signature: v2=<hex>` for the request: `target` is the path and query as sent (percent-encoded bytes, such as httpx's `request.url.raw_path`) and `body` the exact bytes to send. `RequestVerifier(keys).verify(headers, raw_body, method=..., target=...)` checks the key id (several keys may be active during a rotation), a 60-second timestamp window and the signature in constant time, and raises a typed `SignatureError` (`unknown_key`, `stale_timestamp`, `malformed_signature`, `bad_signature`). It also accepts the old `v1=` signature, which covers only the timestamp and body, unless built with `accept_v1=False`. The signing string is defined in the [contract](../../docs/adr/0003-contract/README.md#2-transport-and-signing). Secrets must be at least 32 bytes and are never printed. The tests reproduce the contract's worked example.
