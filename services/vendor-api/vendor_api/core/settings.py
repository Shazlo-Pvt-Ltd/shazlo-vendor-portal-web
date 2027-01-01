import base64
import json
import re
import secrets
from functools import lru_cache
from typing import Annotated, Literal, Self
from urllib.parse import unquote, urlsplit

from pydantic import (
    BeforeValidator,
    Field,
    SecretStr,
    ValidationInfo,
    field_validator,
    model_validator,
)
from pydantic_settings import BaseSettings, NoDecode, SettingsConfigDict
from shazlo_auth.jwks import check_jwks_url
from shazlo_security.passwords import MAX_PASSWORD_LENGTH
from shazlo_security.postgres_url import check_database_tls
from shazlo_security.rate_limit import RateRule
from shazlo_security.settings_checks import check_proxy_networks, exact_origins
from shazlo_security.signing import check_key_id

from vendor_api.db.roles import PUBLISHED_PASSWORDS
from vendor_api.db.session import POSTGRES_SCHEMES
from vendor_api.services.payout_cipher import parse_keys

# The endpoints that have limits (the names `RATE_LIMIT_FAIL_CLOSED` may list).
RATE_LIMITED_ENDPOINTS = frozenset(
    {
        "login",
        "signup",
        "resend_verification",
        "verify_email",
        "forgot_password",
        "set_password",
        "refresh",
        "change_password",
        "staff_invite",
        "asset_sign",
        "asset_register",
        "bulk_import",
        "product_write",
        "store_write",
        "order_write",
        "ifsc_lookup",
        "commission_rules",
        "commission_proposal",
    }
)
# HMAC-SHA256 keys shorter than this are guessable enough to reverse the hashed emails in Redis.
MIN_HMAC_KEY_LENGTH = 32
# The shortest password production may allow.
PROD_PASSWORD_MIN_LENGTH = 12
# A Cloudinary folder path: lower-case segments, so one environment's files never land in another's.
FOLDER_PATH = re.compile(r"^[a-z0-9_-]+(/[a-z0-9_-]+)*$")
# Hosts a production JWT_ISSUER must not name.
LOCAL_HOSTS = frozenset({"localhost", "127.0.0.1", "::1", "0.0.0.0"})  # noqa: S104
# Signing secrets written in the repository, which anyone can sign as us with: the stub
# receiver's development default (docker-compose.yml, .env.example, central-stub's settings) and
# the contract's test vector (docs/adr/0003-contract). Production refuses them.
PUBLISHED_SIGNING_SECRETS = frozenset(
    {
        "central-stub-dev-secret-change-me-0123456789",
        "shazlo-contract-test-secret-not-for-production",
        "internal-dev-secret-core-to-vendor-change-me",
    }
)
# OWASP's Argon2id settings, each as strong as the others (memory in KiB, passes; one lane):
# production hashes at or above one of them, never below all. Tests go lower to stay fast.
ARGON2_FLOORS = ((47_104, 1), (19_456, 2), (12_288, 3), (9_216, 4), (7_168, 5))


def _parse_rule(value: object) -> object:
    """Accepts `"<limit>/<window seconds>"` (e.g. `5/900`) so environment values stay short."""
    if isinstance(value, str):
        limit, separator, window = value.partition("/")
        if not separator:
            raise ValueError('use "<limit>/<window seconds>", e.g. "5/900"')
        return {"limit": limit.strip(), "window_seconds": window.strip()}
    return value


# NoDecode: the environment value is "5/900", not JSON.
Rule = Annotated[RateRule, BeforeValidator(_parse_rule), NoDecode]


class Settings(BaseSettings):
    """Runtime configuration, read from the environment (and `.env` in local dev).

    Settings that carry credentials have no default, so the app refuses to start without them.
    """

    # A bad setting is reported by name and reason, never with the value it was given: a rejected
    # DATABASE_URL or CENTRAL_API_URL can hold a password, and the error of a check across several
    # settings would print all of them.
    model_config = SettingsConfigDict(env_file=".env", extra="ignore", hide_input_in_errors=True)

    # No default: a deploy that forgets ENV must not run with dev safety settings.
    env: Literal["dev", "test", "prod"]
    log_level: str = "INFO"

    # In prod the URL must verify the server's certificate (`?sslmode=verify-full&sslrootcert=...`).
    database_url: str
    # The opt-out, for a database on this machine (or its Unix socket) or a private network only: a
    # URL that names any other host is refused all the same.
    database_allow_private_without_tls: bool = False
    redis_url: str

    # Origins allowed to call the seller app with credentials (the vendor portal).
    # Comma separated in the environment.
    cors_allowed_origins: Annotated[list[str], NoDecode] = ["http://localhost:5174"]
    # Origins allowed to call the admin app (ADR 0011): Shazlo One's Vendors module, and the
    # Shazlo One shell itself, which reads the module's summary for its Home and badge. Bearer
    # tokens only, never credentials. Comma separated in the environment; the admin app refuses
    # plain http origins in prod.
    admin_cors_allowed_origins: Annotated[list[str], NoDecode] = [
        "http://localhost:5193",
        "http://localhost:5192",
    ]

    # Refresh-token cookie (added with vendor login). `Secure` is on by default; turn it off only
    # for local dev. SameSite=None requires Secure (browsers drop the cookie otherwise).
    cookie_secure: bool = True
    cookie_samesite: Literal["strict", "lax", "none"] = "strict"

    # The `iss` of the tokens vendor-api issues itself (ADR 0009): this service's base URL.
    jwt_issuer: str = "http://localhost:8002"
    # RS256 keys, from a directory of `<kid>.pem` files and/or a JSON object {"<kid>": "<PEM>"}.
    # `jwt_signing_kid` picks the key that signs; the others are only published in the JWKS.
    # vendor-api has its own keys, never identity-api's (ADR 0009). The service refuses to start
    # without one: create it with `python -m vendor_api.cli generate-key`.
    jwt_keys_dir: str | None = None
    jwt_keys: SecretStr | None = None
    jwt_signing_kid: str | None = None
    access_token_ttl_seconds: int = Field(default=15 * 60, gt=0, le=3600)

    # Argon2id cost (OWASP baseline: 19 MiB, 2 passes, 1 lane). Changing any of these makes
    # existing hashes rehash on the next successful login, so prod refuses values under every
    # OWASP setting (ARGON2_FLOORS): a typo would weaken every password that signs in.
    argon2_memory_cost_kib: int = 19_456
    argon2_time_cost: int = 2
    argon2_parallelism: int = 1
    # Prod refuses less than the default: a dropped digit would allow one-character passwords.
    password_min_length: int = Field(default=12, ge=1, le=MAX_PASSWORD_LENGTH)

    # Admin tokens come from identity-api (ADR 0009), verified through its JWKS. Only the admin
    # app (`/v1/admin/*`) reads these, and it refuses to start without them (ADR 0011); the
    # seller app accepts only vendor-api's own tokens. The JWKS is fetched lazily on the first
    # admin token and cached. Both settings go together; outside dev the URL must be https.
    identity_jwks_url: str | None = None
    identity_issuer: str | None = None

    # Rate limits (ADR 0009), as "<limit>/<window seconds>". Most endpoints have a limit per
    # client IP and one per subject: the email (hashed) for endpoints that send mail or check a
    # password, the refresh family for refresh, the user for change-password and the vendor for
    # staff invites. A subject is never stored in plain text.
    rate_limit_login_ip: Rule = RateRule(limit=20, window_seconds=60)
    # Failed logins for one email from one client IP (the strict one). Keyed on the pair, so
    # nobody can lock a vendor out from another network.
    rate_limit_login_email: Rule = RateRule(limit=5, window_seconds=900)
    # Every login for one email from any IP (loose): slows guessing spread over many IPs.
    rate_limit_login_email_global: Rule = RateRule(limit=50, window_seconds=3600)
    # Signup creates an account and sends an email (verification, or "you already have one"), so
    # it is limited per IP and per address: nobody can mail-bomb an inbox through it.
    rate_limit_signup_ip: Rule = RateRule(limit=10, window_seconds=3600)
    rate_limit_signup_email: Rule = RateRule(limit=3, window_seconds=3600)
    rate_limit_resend_verification_ip: Rule = RateRule(limit=10, window_seconds=3600)
    rate_limit_resend_verification_email: Rule = RateRule(limit=3, window_seconds=3600)
    rate_limit_verify_email_ip: Rule = RateRule(limit=20, window_seconds=60)
    # Tries for one user (or one unknown token): verifying checks the sign-up password.
    rate_limit_verify_email_user: Rule = RateRule(limit=5, window_seconds=900)
    # Used by the password-reset and invite endpoints (issue #83).
    rate_limit_forgot_password_ip: Rule = RateRule(limit=10, window_seconds=3600)
    rate_limit_forgot_password_email: Rule = RateRule(limit=3, window_seconds=3600)
    rate_limit_set_password_ip: Rule = RateRule(limit=20, window_seconds=900)
    rate_limit_staff_invite_vendor: Rule = RateRule(limit=20, window_seconds=3600)
    # Invites (and resends) from one vendor to one inbox.
    rate_limit_staff_invite_email: Rule = RateRule(limit=3, window_seconds=3600)
    rate_limit_refresh_ip: Rule = RateRule(limit=60, window_seconds=60)
    rate_limit_refresh_session: Rule = RateRule(limit=20, window_seconds=60)
    rate_limit_change_password_user: Rule = RateRule(limit=5, window_seconds=900)
    # Signing an upload lets a user store a file at the provider, so it is limited per user.
    # Not fail-closed by default (a Redis outage should not stop uploads); add `asset_sign` to
    # RATE_LIMIT_FAIL_CLOSED to make it so. 600 an hour is about 65 products of 9 photos (#475).
    rate_limit_asset_sign_user: Rule = RateRule(limit=600, window_seconds=3600)
    # Registering an uploaded image asks Cloudinary's Admin API what was stored, and that quota is
    # the whole account's: a pending asset answers 409 as often as it is asked. So the calls that
    # ask (not those for an image already registered) are limited per user, with room for every
    # signature a user may get and the portal's retries of each (up to 4). Like signing, it is not
    # fail-closed by default: an outage would otherwise strand every file uploaded meanwhile. Add
    # `asset_sign` and `asset_register` to RATE_LIMIT_FAIL_CLOSED to guard the quota instead.
    rate_limit_asset_register_user: Rule = RateRule(limit=2400, window_seconds=3600)
    # A bulk import (or a validation run of one) parses a whole file, so it is limited per vendor.
    # Not fail-closed by default; add `bulk_import` to RATE_LIMIT_FAIL_CLOSED to make it so.
    rate_limit_bulk_import_vendor: Rule = RateRule(limit=10, window_seconds=3600)
    # Saving products (create, edit, submit, delete) and store details or size charts. Counted per
    # user, whatever the names say (they are kept for deployments that set them): it is counted
    # before the token's user is read, so a disabled member's old token must spend no one else's
    # allowance. A new `session_version` (a password change) starts a new count, so an ended token
    # cannot spend its own user's either. Far above what a person editing sends (the portal saves a
    # second after typing stops), it only stops a runaway client from filling the database. Keep the
    # windows short: the portal holds a refused product save until `Retry-After` and sends it again.
    # Not fail-closed by default, so a Redis outage never stops a seller from saving.
    rate_limit_product_write_vendor: Rule = RateRule(limit=300, window_seconds=60)
    rate_limit_store_write_vendor: Rule = RateRule(limit=60, window_seconds=60)
    # Order actions (confirm, cancel, ship), per user (design 9, "others").
    rate_limit_order_write_vendor: Rule = RateRule(limit=120, window_seconds=60)
    # The IFSC lookup needs no account (sign-up uses it), so it is limited per client IP.
    rate_limit_ifsc_lookup_ip: Rule = RateRule(limit=60, window_seconds=60)
    # The commission rules too: sign-up's rate field reads them before any account exists.
    rate_limit_commission_rules_ip: Rule = RateRule(limit=60, window_seconds=60)
    # Each proposal lands in the reviewers' queue, so a brand cannot flood it.
    rate_limit_commission_proposal_vendor: Rule = RateRule(limit=10, window_seconds=3600)
    # What happens when Redis is down. Endpoints listed here answer 503 (fail closed): the ones
    # that check a password (login, verify_email, change_password) so guessing stays limited, and
    # the ones that send email (signup, resend_verification, forgot_password, staff_invite) so an
    # outage cannot be used to flood an inbox. The others skip the limit and log a warning (fail
    # open): refresh (signed-in vendors keep working) and set_password (it needs a 256-bit token,
    # which cannot be guessed at any rate).
    rate_limit_fail_closed: Annotated[list[str], NoDecode] = [
        "login",
        "signup",
        "verify_email",
        "resend_verification",
        "forgot_password",
        "change_password",
        "staff_invite",
    ]
    # Keys the hashes that name subjects in Redis, so a Redis dump does not reveal emails.
    # Every instance must share it, and it is not identity-api's. Required in prod; elsewhere a
    # random key per process. At least 32 characters when set; empty counts as unset.
    rate_limit_hmac_key: SecretStr | None = None
    # IPv6 clients are counted per network of this prefix length, because one host usually
    # holds a whole /64 and could otherwise rotate addresses to dodge the per-IP limits.
    rate_limit_ipv6_prefix: int = 64
    # Networks of the reverse proxies whose X-Forwarded-For header is believed (CIDR, comma
    # separated). Empty: the header is ignored and the TCP peer is the client.
    trusted_proxies: Annotated[list[str], NoDecode] = []

    # Sessions: a refresh token lives 7 days and never outlives its family (30 days after login).
    refresh_token_ttl_days: int = 7
    refresh_family_max_days: int = 30
    # A refresh token used again within this many seconds is a concurrent request (a second tab),
    # not theft: it gets 409 and nothing is revoked. 0 makes any reuse revoke the family.
    refresh_reuse_grace_seconds: int = Field(default=10, ge=0, le=60)

    # How long an invite link (a staff invite, or the invite of a migrated vendor's owner) works,
    # and how long a password-reset link works. A reset is short because it replaces the password.
    invite_token_ttl_minutes: int = Field(default=24 * 60, ge=5, le=14 * 24 * 60)
    reset_token_ttl_minutes: int = Field(default=60, ge=5, le=24 * 60)

    # How long an email-verification link works (24 hours).
    email_verification_ttl_minutes: int = Field(default=24 * 60, ge=5, le=7 * 24 * 60)

    # Sign-up answers no sooner than this after the request arrived, so its response time does not
    # show whether the address already had an account (a new one takes longer to save). Keep it
    # above the slowest usual sign-up. 0 turns it off (the tests).
    signup_min_response_ms: int = Field(default=500, ge=0, le=5000)

    # Transactional email (signup verification, invites, password reset). The code depends on a
    # small interface; the provider is this setting. `console` sends nothing (it logs the link
    # in dev only), `smtp` works with Mailpit locally and with most providers in production.
    email_backend: Literal["console", "smtp"] = "console"
    email_from: str = "Shazlo <no-reply@shazlo.store>"
    smtp_host: str | None = None
    smtp_port: int = Field(default=587, ge=1, le=65535)
    smtp_user: str | None = None
    # A secret with no default: set it in the environment, never in the repository.
    smtp_password: SecretStr | None = None
    # `none` is for a local catcher only: production refuses it.
    smtp_security: Literal["none", "starttls", "ssl"] = "starttls"
    # Give up on an email after this many tries (a pause that doubles between them).
    email_send_attempts: int = Field(default=3, ge=1, le=10)
    # The vendor portal's address, without a trailing slash: the links in emails point here.
    portal_base_url: str = "http://localhost:5174"

    # Cloudinary (ADR 0005): images upload straight from the browser with a signature made here,
    # so the API never handles file bytes. The three credentials go together; without them the
    # asset endpoints answer 503 `uploads_not_configured` and everything else works.
    cloudinary_cloud_name: str | None = None
    cloudinary_api_key: str | None = None
    # A secret with no default: set it in the environment, never in the repository.
    cloudinary_api_secret: SecretStr | None = None
    # Every file lives under `<root>/vendors/<vendor id>/...`. Give each environment its own root.
    cloudinary_root_folder: str = "shazlo"
    # Optional: the name of an upload preset (created in Cloudinary) that is signed into every
    # upload, so the provider can enforce its own size and format limits as a second layer.
    cloudinary_upload_preset: str | None = None
    # Largest image accepted, in bytes. Checked when signing (the size the client declares) and
    # again when registering (the size Cloudinary reports, which is the one that counts).
    upload_max_bytes: int = Field(default=10 * 1024 * 1024, gt=0, le=100 * 1024 * 1024)
    # Bulk product import (.xlsx / .csv): the largest file in bytes, and the most data rows (blank
    # rows do not count). Both are checked before anything is parsed or written.
    import_max_bytes: int = Field(default=2 * 1024 * 1024, gt=0, le=20 * 1024 * 1024)
    import_max_rows: int = Field(default=1000, gt=0, le=5000)

    # Writing events to the outbox when an admin approves something (ADR 0003, section 5). On by
    # default: the event commits with the approval, and the publisher sends it when the central app
    # is configured. Turn it off only for local work: approvals then write no event and say so in
    # the log. It cannot be off while sending is on.
    outbox_events_enabled: bool = True

    # Publishing to the central app (ADR 0003): every request is HMAC-signed with a shared secret.
    # Off by default, so the service runs (and events still queue in the outbox) without a central
    # app. Turning it on needs the three settings below.
    central_publishing_enabled: bool = False
    # The central app's base URL, without a trailing slash (https outside dev).
    # Seals payout numbers (bank account, UPI ID) in the database: AES-256-GCM keys as JSON,
    # {"<kid>": "<base64 of 32 random bytes>"}, and the kid new values are sealed with. Keep old
    # keys in the ring until nothing sealed with them is left. Required in prod; elsewhere, unset
    # means a random key per process (values saved then cannot be opened after a restart, which
    # nothing in dev needs). Generate one with `python -m vendor_api.cli generate-payout-key`.
    payout_encryption_keys: SecretStr | None = None
    payout_encryption_kid: str | None = None
    central_api_url: str | None = None
    # The id the central app knows our secret by (sent as X-Shazlo-Key-Id), and the secret itself:
    # at least 32 characters, never in the repository (docs/runbooks/central-api-key-rotation.md).
    central_signing_key_id: str | None = None
    central_signing_secret: SecretStr | None = None
    # Commands to Core (design section 8.2): stock and order changes. All three or none; without
    # them a command answers 503. Same rules as the CENTRAL_* settings.
    core_api_url: str | None = None
    core_signing_key_id: str | None = None
    core_signing_secret: SecretStr | None = None
    # Reconciliation (ADR 0003, section 6): once a day the worker compares what the central app
    # holds with what vendor-api has published and re-sends the current state of what is behind.
    # `reconcile_at` is the time of day in UTC (HH:MM); the run stops writing while more than
    # `reconcile_max_pending` events wait to be sent, and the next run carries on.
    reconcile_enabled: bool = True
    reconcile_at: str = "03:00"
    reconcile_max_pending: int = Field(default=1000, ge=1, le=1_000_000)

    # The secret Core signs its events with (docs/05-api-design.md section 8.1): one per
    # direction, at least 32 characters. Only the events app reads it, and it refuses to start
    # without one. The key id is the one Core sends as X-Shazlo-Key-Id.
    internal_hmac_secret_inbound: SecretStr | None = None
    internal_hmac_key_id_inbound: str = "k1"

    @field_validator("reconcile_at")
    @classmethod
    def _check_reconcile_at(cls, value: str) -> str:
        if not re.fullmatch(r"([01]\d|2[0-3]):[0-5]\d", value.strip()):
            raise ValueError("RECONCILE_AT must be a time of day like 03:00 (UTC)")
        return value.strip()

    @field_validator("cors_allowed_origins", "admin_cors_allowed_origins", mode="before")
    @classmethod
    def _split_origins(cls, value: object) -> object:
        if isinstance(value, str):
            return [origin.strip() for origin in value.split(",") if origin.strip()]
        return value

    @field_validator("cors_allowed_origins")
    @classmethod
    def _check_origins(cls, value: list[str]) -> list[str]:
        return exact_origins(value)

    @field_validator("admin_cors_allowed_origins")
    @classmethod
    def _check_admin_origins(cls, value: list[str]) -> list[str]:
        # Exact origins only: the admin app is called by two known front ends, never by any page.
        for origin in value:
            parts = urlsplit(origin)
            if origin == "*" or parts.scheme not in ("http", "https") or not parts.hostname:
                raise ValueError("each admin origin must be an exact origin like https://host")
            if parts.path or parts.query or parts.fragment:
                raise ValueError("an admin origin has no path, query or fragment")
        return value

    @field_validator("database_url")
    @classmethod
    def _check_database_url(cls, value: str) -> str:
        if not value.startswith(POSTGRES_SCHEMES):
            raise ValueError("must start with " + ", ".join(POSTGRES_SCHEMES))
        return value

    @model_validator(mode="after")
    def _check_database_tls(self) -> Self:
        if self.env == "prod":
            check_database_tls(
                self.database_url,
                allow_private_without_tls=self.database_allow_private_without_tls,
            )
            if unquote(urlsplit(self.database_url).password or "") in PUBLISHED_PASSWORDS:
                raise ValueError(
                    "DATABASE_URL has a development password from the repository: run db-logins "
                    "with a password of your own"
                )
        return self

    @field_validator("redis_url")
    @classmethod
    def _check_redis_url(cls, value: str) -> str:
        if not value.startswith(("redis://", "rediss://")):
            raise ValueError("must start with redis:// or rediss://")
        return value

    @field_validator("rate_limit_fail_closed", "trusted_proxies", mode="before")
    @classmethod
    def _split_list(cls, value: object) -> object:
        if isinstance(value, str):
            return [item.strip() for item in value.split(",") if item.strip()]
        return value

    @field_validator("rate_limit_fail_closed")
    @classmethod
    def _check_fail_closed(cls, value: list[str]) -> list[str]:
        unknown = set(value) - RATE_LIMITED_ENDPOINTS
        if unknown:
            raise ValueError(
                f"unknown endpoint(s) {sorted(unknown)}; use {sorted(RATE_LIMITED_ENDPOINTS)}"
            )
        return value

    @field_validator("trusted_proxies")
    @classmethod
    def _check_trusted_proxies(cls, value: list[str], info: ValidationInfo) -> list[str]:
        check_proxy_networks(value, production=info.data.get("env") == "prod")
        return value

    @field_validator("password_min_length")
    @classmethod
    def _check_password_min_length(cls, value: int, info: ValidationInfo) -> int:
        if info.data.get("env") == "prod" and value < PROD_PASSWORD_MIN_LENGTH:
            raise ValueError(f"must be at least {PROD_PASSWORD_MIN_LENGTH} in prod")
        return value

    @field_validator("rate_limit_ipv6_prefix")
    @classmethod
    def _check_ipv6_prefix(cls, value: int) -> int:
        if not 1 <= value <= 128:
            raise ValueError("must be between 1 and 128")
        return value

    @model_validator(mode="after")
    def _check_identity(self) -> Self:
        url = (self.identity_jwks_url or "").strip() or None
        issuer = (self.identity_issuer or "").strip() or None
        self.identity_jwks_url, self.identity_issuer = url, issuer
        if (url is None) != (issuer is None):
            raise ValueError("IDENTITY_JWKS_URL and IDENTITY_ISSUER go together")
        if url is None:
            return self  # the admin app refuses to start without them (ADR 0011)
        try:
            # Plain http is for dev (a compose hostname); anywhere else the keys that decide
            # which admin tokens are valid must not travel unprotected.
            check_jwks_url(url, allow_insecure=self.env == "dev")
        except ValueError as error:
            raise ValueError(f"IDENTITY_JWKS_URL: {error}") from error
        if self.env != "dev" and not url.startswith("https://"):
            raise ValueError("IDENTITY_JWKS_URL must be https outside dev")
        return self

    @model_validator(mode="after")
    def _rate_limit_key(self) -> Self:
        key = self.rate_limit_hmac_key
        if key is not None and not key.get_secret_value().strip():
            key = None  # `RATE_LIMIT_HMAC_KEY=` copied from .env.example means "not set"
        if key is None:
            if self.env == "prod":
                # Only the seller app rate-limits; it refuses to start without the key in prod.
                self.rate_limit_hmac_key = None
                return self
            key = SecretStr(secrets.token_hex(32))
        elif len(key.get_secret_value()) < MIN_HMAC_KEY_LENGTH:
            # In every env: a short key set on purpose is a mistake wherever it is made.
            raise ValueError(
                f"RATE_LIMIT_HMAC_KEY must be at least {MIN_HMAC_KEY_LENGTH} characters"
            )
        self.rate_limit_hmac_key = key
        return self

    @model_validator(mode="after")
    def _check_payout_keys(self) -> Self:
        keys = self.payout_encryption_keys
        if keys is not None and not keys.get_secret_value().strip():
            keys = None  # `PAYOUT_ENCRYPTION_KEYS=` copied from .env.example means "not set"
        kid = (self.payout_encryption_kid or "").strip() or None
        if keys is None:
            if kid is not None:
                raise ValueError("PAYOUT_ENCRYPTION_KID is set but PAYOUT_ENCRYPTION_KEYS is not")
            if self.env == "prod":
                # Only the seller app seals payout numbers; it refuses to start without them. The
                # admin app reads them masked and the worker never touches them.
                self.payout_encryption_keys, self.payout_encryption_kid = None, None
                return self
            kid = "ephemeral"
            key = base64.b64encode(secrets.token_bytes(32)).decode()
            keys = SecretStr(json.dumps({kid: key}))
        try:
            ring = parse_keys(keys.get_secret_value())
        except ValueError as error:
            raise ValueError(str(error)) from None
        if kid is None:
            raise ValueError("PAYOUT_ENCRYPTION_KID is required with PAYOUT_ENCRYPTION_KEYS")
        if kid not in ring:
            raise ValueError("PAYOUT_ENCRYPTION_KID must name a key in PAYOUT_ENCRYPTION_KEYS")
        self.payout_encryption_keys, self.payout_encryption_kid = keys, kid
        return self

    @field_validator("portal_base_url")
    @classmethod
    def _check_portal_base_url(cls, value: str) -> str:
        value = value.strip().rstrip("/")
        if not value.startswith(("http://", "https://")) or " " in value or "#" in value:
            raise ValueError(
                "must be an http(s) address without a fragment, e.g. https://vendors.shazlo.store"
            )
        return value

    def _check_signed_peer(
        self,
        prefix: str,
        url: str | None,
        url_name: str,
        key_id: str | None,
        secret: SecretStr | None,
    ) -> tuple[str | None, str | None, SecretStr | None]:
        """The address, key id and secret of a service we send signed requests to."""
        # `CENTRAL_API_URL=` copied from .env.example means "not set".
        url = (url or "").strip().rstrip("/") or None
        key_id = (key_id or "").strip() or None
        if secret is not None and not secret.get_secret_value().strip():
            secret = None
        if key_id is not None:
            try:
                check_key_id(key_id)
            except ValueError as error:
                raise ValueError(f"{prefix}_SIGNING_KEY_ID: {error}") from None
        if url is not None:
            parts = urlsplit(url)
            try:
                _ = parts.port  # raises for one that is not a number up to 65535
            except ValueError:
                raise ValueError(f"{url_name} must be an http(s) URL") from None
            if parts.scheme not in {"http", "https"} or not parts.hostname:
                raise ValueError(f"{url_name} must be an http(s) URL")
            if parts.scheme != "https" and self.env != "dev":
                raise ValueError(f"{url_name} must be https outside dev")
            if parts.query or parts.fragment or parts.username or parts.password:
                raise ValueError(f"{url_name} must not hold credentials, a query or a fragment")
        if secret is not None and len(secret.get_secret_value()) < MIN_HMAC_KEY_LENGTH:
            raise ValueError(
                f"{prefix}_SIGNING_SECRET must be at least {MIN_HMAC_KEY_LENGTH} characters"
            )
        if (
            self.env == "prod"
            and secret is not None
            and secret.get_secret_value().strip() in PUBLISHED_SIGNING_SECRETS
        ):
            raise ValueError(
                f"{prefix}_SIGNING_SECRET is a development or test secret from the repository: "
                "generate one for prod (docs/runbooks/central-api-key-rotation.md)"
            )
        return url, key_id, secret

    @model_validator(mode="after")
    def _check_core(self) -> Self:
        url, key_id, secret = self._check_signed_peer(
            "CORE",
            self.core_api_url,
            "CORE_API_URL",
            self.core_signing_key_id,
            self.core_signing_secret,
        )
        self.core_api_url, self.core_signing_key_id = url, key_id
        self.core_signing_secret = secret
        if len({url is None, key_id is None, secret is None}) != 1:
            raise ValueError(
                "CORE_API_URL, CORE_SIGNING_KEY_ID and CORE_SIGNING_SECRET go together"
            )
        return self

    @model_validator(mode="after")
    def _check_central(self) -> Self:
        url, key_id, secret = self._check_signed_peer(
            "CENTRAL",
            self.central_api_url,
            "CENTRAL_API_URL",
            self.central_signing_key_id,
            self.central_signing_secret,
        )
        self.central_api_url, self.central_signing_key_id = url, key_id
        self.central_signing_secret = secret
        if self.central_publishing_enabled and not self.outbox_events_enabled:
            raise ValueError("CENTRAL_PUBLISHING_ENABLED needs OUTBOX_EVENTS_ENABLED")
        if self.central_publishing_enabled and (url is None or key_id is None or secret is None):
            raise ValueError(
                "CENTRAL_PUBLISHING_ENABLED needs CENTRAL_API_URL, CENTRAL_SIGNING_KEY_ID and "
                "CENTRAL_SIGNING_SECRET"
            )
        return self

    @model_validator(mode="after")
    def _check_internal_secret(self) -> Self:
        # `INTERNAL_HMAC_KEY_ID_INBOUND=` copied from .env.example means the default.
        key_id = self.internal_hmac_key_id_inbound.strip() or "k1"
        try:
            check_key_id(key_id)
        except ValueError as error:
            raise ValueError(f"INTERNAL_HMAC_KEY_ID_INBOUND: {error}") from None
        self.internal_hmac_key_id_inbound = key_id
        secret = self.internal_hmac_secret_inbound
        if secret is None or not secret.get_secret_value().strip():
            self.internal_hmac_secret_inbound = None  # copied empty from .env.example: not set
            return self
        if len(secret.get_secret_value()) < MIN_HMAC_KEY_LENGTH:
            raise ValueError(
                f"INTERNAL_HMAC_SECRET_INBOUND must be at least {MIN_HMAC_KEY_LENGTH} characters"
            )
        if self.env == "prod" and secret.get_secret_value().strip() in PUBLISHED_SIGNING_SECRETS:
            raise ValueError(
                "INTERNAL_HMAC_SECRET_INBOUND is a development secret from the repository: "
                "generate one for prod"
            )
        return self

    @model_validator(mode="after")
    def _check_cloudinary(self) -> Self:
        # `CLOUDINARY_API_KEY=` copied from .env.example means "not set".
        name = (self.cloudinary_cloud_name or "").strip() or None
        key = (self.cloudinary_api_key or "").strip() or None
        secret = self.cloudinary_api_secret
        if secret is not None and not secret.get_secret_value().strip():
            secret = None
        self.cloudinary_cloud_name, self.cloudinary_api_key = name, key
        self.cloudinary_api_secret = secret
        if len({name is None, key is None, secret is None}) != 1:
            raise ValueError(
                "CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY and CLOUDINARY_API_SECRET go together"
            )
        if name is not None and not re.fullmatch(r"[A-Za-z0-9_-]+", name):
            raise ValueError("CLOUDINARY_CLOUD_NAME may only hold letters, digits, - and _")
        root = self.cloudinary_root_folder.strip().strip("/")
        if not FOLDER_PATH.match(root):
            raise ValueError(
                "CLOUDINARY_ROOT_FOLDER must be lower-case letters, digits, - and _ "
                "(segments may be separated by /)"
            )
        self.cloudinary_root_folder = root
        self.cloudinary_upload_preset = (self.cloudinary_upload_preset or "").strip() or None
        return self

    @field_validator("email_from")
    @classmethod
    def _check_email_from(cls, value: str) -> str:
        value = value.strip()
        if "@" not in value or "\r" in value or "\n" in value:
            raise ValueError("must be an address such as 'Shazlo <no-reply@shazlo.store>'")
        return value

    @model_validator(mode="after")
    def _check_email(self) -> "Settings":
        if self.email_backend == "smtp" and not self.smtp_host:
            raise ValueError("EMAIL_BACKEND=smtp requires SMTP_HOST")
        if bool(self.smtp_user) != bool(
            self.smtp_password and self.smtp_password.get_secret_value()
        ):
            raise ValueError("SMTP_USER and SMTP_PASSWORD go together")
        if self.smtp_user and self.smtp_security == "none":
            # smtplib would send the credentials in clear text, in any environment.
            raise ValueError("SMTP_USER and SMTP_PASSWORD need SMTP_SECURITY=starttls or ssl")
        if self.env == "prod":
            if self.email_backend != "smtp":
                raise ValueError("EMAIL_BACKEND=console sends nothing: use smtp in prod")
            if self.smtp_security == "none":
                raise ValueError("SMTP_SECURITY=none is not allowed in prod")
            if not self.portal_base_url.startswith("https://"):
                raise ValueError("PORTAL_BASE_URL must be https in prod")
        return self

    @model_validator(mode="after")
    def _check_argon2(self) -> Self:
        if self.env != "prod":
            return self
        memory, passes = self.argon2_memory_cost_kib, self.argon2_time_cost
        if not any(memory >= m and passes >= t for m, t in ARGON2_FLOORS):
            settings = ", ".join(f"{m} and {t}" for m, t in ARGON2_FLOORS)
            raise ValueError(
                "ARGON2_MEMORY_COST_KIB and ARGON2_TIME_COST must be at least one of OWASP's "
                f"settings in prod: {settings}"
            )
        if self.argon2_parallelism < 1:
            raise ValueError("ARGON2_PARALLELISM must be at least 1 in prod")
        return self

    @model_validator(mode="after")
    def _check_cookie(self) -> "Settings":
        if self.cookie_samesite == "none" and not self.cookie_secure:
            raise ValueError("COOKIE_SAMESITE=none requires COOKIE_SECURE=true")
        if self.env == "prod" and not self.cookie_secure:
            raise ValueError("COOKIE_SECURE=false is not allowed in prod")
        return self

    @model_validator(mode="after")
    def _check_issuer(self) -> "Settings":
        issuer = self.jwt_issuer.strip().rstrip("/")
        if self.env == "prod":
            host = urlsplit(issuer).hostname or ""
            if not issuer.startswith("https://") or host in LOCAL_HOSTS:
                # The default (http://localhost:8002) left in place would put a localhost `iss`
                # into every production token.
                raise ValueError("JWT_ISSUER must be this service's public https URL in prod")
        if self.identity_issuer and issuer == self.identity_issuer.strip().rstrip("/"):
            # Vendor and admin tokens share `aud=vendor-api`; the issuer is one of the two things
            # (with the signing keys) that keeps them apart.
            raise ValueError("JWT_ISSUER must differ from IDENTITY_ISSUER")
        return self


@lru_cache
def get_settings() -> Settings:
    return Settings()
