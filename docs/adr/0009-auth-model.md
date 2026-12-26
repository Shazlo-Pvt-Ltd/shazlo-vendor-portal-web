# 0009. Auth model: RS256 JWTs, JWKS and roles for Shazlo-One and the vendor API

- Status: accepted
- Date: 2026-10-24 (accepted 2026-11-09)
- Issue: #31
- Related: [ROADMAP](../ROADMAP.md) Phases 1, 2, 6 and 7; [0001-iframe-postmessage-protocol.md](0001-iframe-postmessage-protocol.md); [0004-authentication.md](0004-authentication.md) (partly superseded, because it describes the old vendor-admin service model); [0010-shared-security-package.md](0010-shared-security-package.md)

## Context

Every admin and vendor route must know its caller from a verified token. The rewrite adds two kinds of sign-in:

- **Admins** of Shazlo-One (the admin shell). They are managed centrally and reach every module, such as vendor-admin, through the shell.
- **Vendors**, who use the vendor portal and only ever see their own data.

Several services must trust the same admin identity without sharing a database or a secret, so the signing key has to be public-key based. The iframe protocol ([0001-iframe-postmessage-protocol.md](0001-iframe-postmessage-protocol.md)) needs a short-lived access token to call the shell and trusted services. The admin shell also needs a way to issue tokens to modules without reusing the browser's identity fields.

Customer sign-in (guest and account) is out of scope. It stays in Core as decided in [0004-authentication.md](0004-authentication.md).

## Decision

### Admin tokens (identity-api)

`identity-api` is the only issuer of admin tokens. They are RS256 JWTs.

| Claim | Value |
| --- | --- |
| `iss` | The identity-api base URL (a setting, for example `https://identity.shazlo.store`) |
| `sub` | The admin's UUID |
| `aud` | **One** service name, for example `vendor-api` or `identity-api` |
| `roles` | Array of role names, for example `["vendor_reviewer"]` |
| `iat`, `exp` | Issue and expiry time. `exp - iat` is 15 minutes for an identity-api token and 5 minutes for an exchanged one (below) |
| `jti` | Unique token ID, for logs and tracing |

Rules:

- **Audience per service.** A token is valid for exactly one service. A service rejects any token whose `aud` is not its own name, so a token for `vendor-api` is useless against another service.
- **Which roles get which audience** is a map in identity-api's settings (`AUDIENCE_ROLES`, by default `vendor-api` for `super_admin` and `vendor_reviewer`). An admin gets a token for a service only if one of their roles is listed for it. identity-api itself is never in the map and can never be a token-exchange target: its own tokens come only from login and refresh. A new service adds its audience and the roles it accepts to the map.
- **No personal data beyond ids.** Email and display name are returned by login and `GET /v1/me`, not placed in the token.
- **Algorithm is pinned.** Services accept `RS256` only and reject `none`, `HS*` and any other `alg`. They check `iss`, `aud` and `exp` (30 seconds of leeway) and require `sub`, `roles` and `kid`.

### JWKS, key rotation and caching

- identity-api serves `GET /.well-known/jwks.json` with the public keys. Each key has a `kid` and every token header carries the `kid` it was signed with.
- Keys are RSA 2048-bit. The private key comes from the environment or secret store and is never committed. Local development uses a generated key.
- **Rotation every 90 days**, and immediately after any suspected leak:
  1. Add the new key to the JWKS (it is published but not used for signing yet).
  2. After at least one cache TTL (below), start signing with the new key.
  3. Keep the old key in the JWKS until every token it signed has expired (15 minutes) plus one cache TTL, then remove it.
  An emergency rotation skips the waiting and removes the old key at once. All admin sessions then end and admins sign in again.
- **Caching in services.** The JWKS response sets `Cache-Control: max-age=600`. Services cache it for 10 minutes. On a `kid` they do not know, they refetch **at most once per minute**. If a refetch fails, they keep the cache and reject unknown tokens until the next retry. This avoids a cache stampede.

### Sessions, refresh and logout

- **Two token kinds.** The access token is the JWT above. The refresh token is an **opaque random value (256 bits)**, not a JWT.
- **Lifetimes.** Access token 15 minutes. Refresh token 7 days, rotated on every use, and a token family ends 30 days after login whatever the activity.
- **Storage on the server.** identity-api stores refresh tokens and family metadata in Redis, keyed by family ID and SHA-256 token hash. Redis is the preferred store here because refresh tokens are short-lived, high-churn and already suit TTL-based expiry, fast revocation and family invalidation. A Postgres fallback is possible, but it is not the default design for this flow.
- **Rotation and reuse detection.** `POST /v1/auth/refresh` returns a new access and refresh token and marks the old refresh token used. If an already-used token comes back within 10 seconds of its first use (two tabs refreshing at once), the answer is `409 refresh_conflict` and nothing is revoked; the browser already holds the new cookie, so a retry works. After that window, a used token revokes the whole family and logs out every session in it. This protects against replay and token theft.
- **Ending sessions by the database.** Each refresh family carries the user's `session_version`, a number in the service's own database that moves on in the transaction that ends the user's sessions (identity-api: password change, reset, deactivation; vendor-api: also disabling and enabling a team member). Refresh refuses an older one, so a failed Redis call cannot bring a session back. Each service's own access tokens carry the number too, and the service, which reads the user on every request anyway, answers `401` to one of another number. So a password change or reset, or disabling a user, ends those access tokens at once. A token without the claim counts as version 0.
- **Storage in the browser.** The shell keeps the refresh token in an `HttpOnly`, `Secure`, `SameSite=Strict` cookie named `__Host-identity_refresh`; vendor-api's is `__Host-vendor_refresh`. It is host-only (no `Domain` attribute), so the browser sends it only to the host that set it, never to another service on the same parent domain. That alone does not say who set a cookie: any host under the parent domain may set one of a plain name for all of them. The `__Host-` prefix does: a browser accepts such a name only from the host itself, over a secure connection, with `Secure`, `Path=/` and no `Domain`. The services never read the plain name (`identity_refresh`, `vendor_refresh`) while `COOKIE_SECURE` is on, not even as a fallback, and expire a leftover one. They compare the name exactly, as the browser does (`shazlo_security.cookies`): a parser that trims more whitespace than the browser would accept a name the browser never held to the prefix's rules. With `COOKIE_SECURE=false` (local plain http only; production refuses it) browsers would drop the prefixed name, so the plain name on path `/v1/auth` is used. The price of the prefix is `Path=/`: the cookie reaches every path of its host. Only the refresh and logout routes read it, and neither the services nor a proxy in front of them may log the `Cookie` header.
- **Tokens for modules.** The shell holds an access token for `identity-api`. For each module it calls `POST /v1/auth/token` with that token and the audience it wants, and gets a 5-minute token for the target service. The token carries only the admin's roles that are listed for that audience, its `exp` never goes past the `exp` of the identity-api token that asked for it, and no refresh token comes with it.
- **Logout** revokes the token family and clears the cookie. With Redis down the family cannot be revoked and lives until it expires; the answer is `503`, and the cookie is cleared all the same, so the browser no longer holds the session. Access tokens already issued stay valid until they expire (at most 15 minutes), which is accepted, because services verify tokens without calling identity-api on every request. Only the server can remove the `HttpOnly` cookie, so a browser app that could not reach it keeps a "sign-out pending" flag in `localStorage` (no token, name or address) and restores no session until the sign-out is confirmed or someone signs in.
- **Deactivating an admin** revokes all their families and their identity-api access tokens; a token already exchanged for another service lives out its 5 minutes. A change of roles applies when the next access token is issued, so within 15 minutes. Exchanged tokens read roles from the database, so a role change applies to the next exchange at once.
- **Passwords** use Argon2id. A new password must have at least 12 characters and must not be a common one (a list that ships with `packages/py-security`, so nothing is looked up online), only the email's name or Shazlo's with digits or symbols, only symbols, or fewer than 4 different characters. Login never applies these rules, so nobody is locked out. Login errors are the same for an unknown email and a wrong password. Login, refresh and token exchange are rate limited.

### Roles

- Roles are plain strings stored in `roles` and `admin_roles` (many to many) in identity-api, with a seed script for the first `super_admin`.
- **`super_admin`**: manages admins and roles, and passes every role check in every service.
- **`vendor_reviewer`**: reviews vendor brand profiles and products in vendor-admin.
- **Extensibility.** A new service adds roles named `<area>_<role>` through a migration or seed, and adds them to the audience map. Services check roles through one shared helper, `require_role(..)`, which reads the token and the service's role config.
- Permissions are checked in the service, on the object. Unknown or foreign objects return 404.

### Vendor auth (vendor-api)

- Vendors are **separate from admins**: `vendor_users` live in vendor-api's own database, with their own Argon2id passwords, email verification and invite flow (Phase 2). There is no shared user table.
- vendor-api issues its **own** RS256 tokens, with its own key and JWKS, `iss` set to vendor-api, `aud` `vendor-api`, `sub` the vendor user, a `vendor_id` claim, a vendor role (`owner` or `staff`) and the user's `session_version`, so that ending a user's sessions ends their access tokens too.
- vendor-api keeps two route groups. `/v1/vendor/*` accepts **only** vendor-api-issued tokens. `/v1/admin/*` accepts **only** identity-api-issued tokens, verified through the JWKS. A token from one issuer cannot pass the other route group.
- **Identity always comes from the token.**
  - The reviewer on a review is the `sub` of the admin token. A `reviewer_id` in a body, query or header is ignored or rejected.
  - A vendor's `vendor_id` is the claim in their token. Every vendor query is scoped by it, and another vendor's object returns 404.

## Consequences

- Services verify tokens locally and need no call to identity-api per request. The cost is that revocation is not instant: up to 15 minutes for logout or a role change, and up to 5 for a deactivated admin's exchanged tokens.
- Module tokens last 5 minutes, which matches the "about 5 minutes" that [0001-iframe-postmessage-protocol.md](0001-iframe-postmessage-protocol.md) assumed. The shell's own identity-api token lasts 15 minutes. The shell's refresh rule (at about 80% of the lifetime) works for both.
- identity-api is a single point of failure for sign-in and token refresh. A token already issued keeps working, and services keep serving with cached keys, if identity-api is briefly down.
- Two issuers (identity-api and vendor-api) mean two signing keys and two JWKS to rotate. In return a vendor token can never act as an admin.
- **[0004-authentication.md](0004-authentication.md) is partly superseded.** For Shazlo-One admins and for vendors, this ADR replaces its text about the vendor-admin service issuing vendor and admin tokens and the refresh family design in the old approach.
- Follow-ups: implement in Phase 1 (identity-api) and Phase 2 (vendor-api); add a JWT verification helper that all services share; document the key rotation steps in a runbook.
  - **Done in Phase 1:** identity-api (login, refresh with reuse detection, logout, change-password, token exchange, admin management, rate limits), `packages/py-auth` (the verifier, JWKS client and `require_role`) and the [key-rotation runbook](../runbooks/jwt-key-rotation.md).
  - **Done in Phase 2:** vendor-api issues and verifies its own tokens with its own key and JWKS, with the vendor cookie (`vendor_refresh`, later `__Host-vendor_refresh`, host-only) and Redis prefix (`vendor:`) kept apart from identity-api's (`identity_refresh`, `identity:`); `/v1/admin/*` accepts only identity-api tokens through its JWKS, and the reviewer always comes from the token; the shared code is in `packages/py-security` ([0010-shared-security-package.md](0010-shared-security-package.md)); the runbook covers both services; an end-to-end test covers the flow and a key rotation with a token in flight.
  - **Still open:** the Shazlo-One shell (Phase 6) and the vendor-admin module (Phase 7), which use exchanged tokens for vendor-api's `/v1/admin/*`; an access-token revocation list if 15 minutes of lag ever proves too long.

## Alternatives considered

- **A hosted auth service** (Auth0, Firebase, Cognito). Less code, but a second user store, per-user pricing and a dependency for a small internal admin group. Rejected, in line with [0004-authentication.md](0004-authentication.md).
- **HS256 with a shared secret.** Every verifying service could also forge tokens. Rejected for RS256 with public keys.
- **One issuer for admins and vendors.** Simpler, but one compromise or bug would cross the admin and vendor boundary. Rejected.
- **Opaque access tokens with introspection.** Instant revocation, but every request needs a call to identity-api. Rejected for short-lived JWTs.
- **Redis refresh families ([0004-authentication.md](0004-authentication.md)).** Preferred for the operational model in this ADR because refresh tokens are short-lived, high-churn, and map naturally to TTLs and family invalidation. This adds Redis to the stack, but it is a better fit than storing every rotated token in Postgres.
- **Stateless refresh JWTs.** No server state, but no real logout or reuse detection. Rejected.
- **5-minute access tokens.** Shorter revocation lag, but more refresh traffic. 15 minutes was chosen to match [0004-authentication.md](0004-authentication.md). Exchanged module tokens are 5 minutes (see Sessions, refresh and logout).
