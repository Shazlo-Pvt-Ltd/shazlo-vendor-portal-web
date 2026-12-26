import secrets
from functools import lru_cache
from typing import Annotated, Literal, Self
from urllib.parse import urlsplit

from pydantic import (
    BeforeValidator,
    Field,
    SecretStr,
    ValidationInfo,
    field_validator,
    model_validator,
)
from pydantic_settings import BaseSettings, NoDecode, SettingsConfigDict
from shazlo_security.passwords import MAX_PASSWORD_LENGTH
from shazlo_security.postgres_url import check_database_tls
from shazlo_security.rate_limit import RateRule
from shazlo_security.settings_checks import check_proxy_networks, exact_origins

from identity_api.db.session import POSTGRES_SCHEMES

RATE_LIMITED_ENDPOINTS = frozenset({"login", "refresh", "token", "change_password"})
# HMAC-SHA256 keys shorter than this are guessable enough to reverse the hashed emails in Redis.
MIN_HMAC_KEY_LENGTH = 32
# The shortest password production may allow.
PROD_PASSWORD_MIN_LENGTH = 12
# OWASP's equally strong Argon2id settings (1 lane), as the least memory in KiB for a number of
# passes: fewer passes need more memory. Prod refuses anything below all of them; more passes
# than five do not lower the memory further.
OWASP_ARGON2_MIN_MEMORY_KIB = {1: 47_104, 2: 19_456, 3: 12_288, 4: 9_216, 5: 7_168}
# Hosts a production JWT_ISSUER must not name.
LOCAL_HOSTS = frozenset({"localhost", "127.0.0.1", "::1", "0.0.0.0"})  # noqa: S104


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

    # hide_input_in_errors: the error is printed when the service fails to start, and the value
    # of a mistyped setting can be a password in a URL, a key or (for a model check) all of them.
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

    # Origins allowed to call the API with credentials (the Shazlo One shell: its dev server on 5192
    # and `vite preview` on 4192). Comma separated in the environment.
    cors_allowed_origins: Annotated[list[str], NoDecode] = [
        "http://localhost:5192",
        "http://localhost:4192",
    ]

    # Refresh-token cookie. `Secure` is on by default; turn it off only for local dev.
    # SameSite=None requires Secure (browsers drop the cookie otherwise), so that pair is refused.
    # The cookie-authenticated endpoints also check Origin against `cors_allowed_origins`.
    cookie_secure: bool = True
    cookie_samesite: Literal["strict", "lax", "none"] = "strict"

    jwt_issuer: str = "http://localhost:8001"
    # RS256 keys, from a directory of `<kid>.pem` files and/or a JSON object {"<kid>": "<PEM>"}.
    # `jwt_signing_kid` picks the key that signs; the others are only published in the JWKS.
    jwt_keys_dir: str | None = None
    jwt_keys: SecretStr | None = None
    jwt_signing_kid: str | None = None
    # Which roles may get a token for which other service (ADR 0009), as JSON in the
    # environment. An admin gets a token for a service if at least one of their roles is listed
    # for it, and the token carries only those roles. Adding a service is a settings change only.
    # identity-api itself is not listed: only login and refresh issue its tokens.
    audience_roles: dict[str, list[str]] = {
        "vendor-api": ["super_admin", "vendor_reviewer"],
    }
    # Bounded so a typo cannot issue tokens that never verify (0 or negative) or that outlive
    # key rotation (the rotation runbook's waits assume at most an hour).
    access_token_ttl_seconds: int = Field(default=15 * 60, gt=0, le=3600)
    # Lifetime of a token from `POST /v1/auth/token` (ADR 0001: about 5 minutes). It never
    # outlives the identity-api token that asked for it.
    exchanged_token_ttl_seconds: int = Field(default=5 * 60, ge=30, le=15 * 60)
    refresh_token_ttl_days: int = 7
    refresh_family_max_days: int = 30
    # Two tabs that refresh at the same moment send the same token, and the second one looks
    # like reuse of a stolen token. A token reused less than this many seconds after its first
    # use gets 409 `refresh_conflict` instead: nothing is revoked, and the browser already holds
    # the new cookie the first request set, so a retry works. The trade-off: inside the window a
    # replay is not treated as theft. A thief who replays a token just after the real client gets
    # no new token, but goes unnoticed; if the thief refreshes first, the real client's refresh
    # gets 409 and the family is only revoked when the client tries again after the window.
    # 0 disables the window (any reuse revokes the family at once).
    refresh_reuse_grace_seconds: int = Field(default=10, ge=0, le=60)

    # Argon2id cost (OWASP baseline: 19 MiB, 2 passes, 1 lane). A stored hash weaker than this
    # is rehashed at the next successful login; a stronger one is kept, so lowering the cost
    # changes new passwords only. Prod refuses a cost weaker than every OWASP setting (a dropped
    # digit would make every new hash weak); elsewhere the tests use tiny costs to stay fast.
    argon2_memory_cost_kib: int = Field(default=19_456, ge=8)
    argon2_time_cost: int = Field(default=2, ge=1)
    argon2_parallelism: int = Field(default=1, ge=1)

    # Prod refuses less than the default: a dropped digit would allow one-character passwords.
    password_min_length: int = Field(default=12, ge=1, le=MAX_PASSWORD_LENGTH)

    # Rate limits (ADR 0009), as "<limit>/<window seconds>". Each endpoint has a limit per
    # client IP and one per subject: the email (hashed) for login, the refresh family for
    # refresh, the admin for token exchange and change-password.
    rate_limit_login_ip: Rule = RateRule(limit=20, window_seconds=60)
    # Failed logins for one email from one client IP (the strict one). Keyed on the pair, so
    # nobody can lock an admin out from another network.
    rate_limit_login_email: Rule = RateRule(limit=5, window_seconds=900)
    # Every login for one email from any IP (loose): slows guessing spread over many IPs.
    rate_limit_login_email_global: Rule = RateRule(limit=50, window_seconds=3600)
    rate_limit_refresh_ip: Rule = RateRule(limit=60, window_seconds=60)
    rate_limit_refresh_session: Rule = RateRule(limit=20, window_seconds=60)
    rate_limit_token_ip: Rule = RateRule(limit=120, window_seconds=60)
    rate_limit_token_admin: Rule = RateRule(limit=60, window_seconds=60)
    rate_limit_change_password_admin: Rule = RateRule(limit=5, window_seconds=900)
    # What happens when Redis is down. Endpoints listed here answer 503 (fail closed: password
    # guessing must stay limited); the others skip the limit (fail open: availability first).
    rate_limit_fail_closed: Annotated[list[str], NoDecode] = ["login", "change_password"]
    # Keys the hashes that name subjects in Redis, so a Redis dump does not reveal emails.
    # Every instance must share it. Required in prod; elsewhere a random key per process.
    # At least 32 characters when set; empty counts as unset.
    rate_limit_hmac_key: SecretStr | None = None
    # IPv6 clients are counted per network of this prefix length, because one host usually
    # holds a whole /64 and could otherwise rotate addresses to dodge the per-IP limits.
    rate_limit_ipv6_prefix: int = 64
    # Networks of the reverse proxies whose X-Forwarded-For header is believed (CIDR, comma
    # separated). Empty: the header is ignored and the TCP peer is the client.
    trusted_proxies: Annotated[list[str], NoDecode] = []

    @field_validator("cors_allowed_origins", mode="before")
    @classmethod
    def _split_origins(cls, value: object) -> object:
        if isinstance(value, str):
            return [origin.strip() for origin in value.split(",") if origin.strip()]
        return value

    @field_validator("cors_allowed_origins")
    @classmethod
    def _check_origins(cls, value: list[str]) -> list[str]:
        return exact_origins(value)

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
    def _rate_limit_key(self) -> Self:
        key = self.rate_limit_hmac_key
        if key is not None and not key.get_secret_value().strip():
            key = None  # `RATE_LIMIT_HMAC_KEY=` copied from .env.example means "not set"
        if key is None:
            if self.env == "prod":
                raise ValueError("RATE_LIMIT_HMAC_KEY is required in prod")
            key = SecretStr(secrets.token_hex(32))
        elif len(key.get_secret_value()) < MIN_HMAC_KEY_LENGTH:
            # In every env: a short key set on purpose is a mistake wherever it is made.
            raise ValueError(
                f"RATE_LIMIT_HMAC_KEY must be at least {MIN_HMAC_KEY_LENGTH} characters"
            )
        self.rate_limit_hmac_key = key
        return self

    @field_validator("audience_roles")
    @classmethod
    def _check_audience_roles(cls, value: dict[str, list[str]]) -> dict[str, list[str]]:
        if "identity-api" in value:
            raise ValueError(
                "must not include identity-api: only login and refresh issue its tokens"
            )
        if any(not audience or not roles for audience, roles in value.items()):
            raise ValueError("every audience needs a name and at least one role")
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
        return self

    @field_validator("redis_url")
    @classmethod
    def _check_redis_url(cls, value: str) -> str:
        if not value.startswith(("redis://", "rediss://")):
            raise ValueError("must start with redis:// or rediss://")
        return value

    @model_validator(mode="after")
    def _check_cookie_flags(self) -> "Settings":
        if self.cookie_samesite == "none" and not self.cookie_secure:
            raise ValueError("cookie_samesite='none' requires cookie_secure=true")
        if self.env == "prod" and not self.cookie_secure:
            raise ValueError("COOKIE_SECURE=false is not allowed in prod")
        return self

    @model_validator(mode="after")
    def _check_argon2_cost(self) -> "Settings":
        if self.argon2_memory_cost_kib < 8 * self.argon2_parallelism:
            raise ValueError("ARGON2_MEMORY_COST_KIB must be at least 8 per lane")
        passes = min(self.argon2_time_cost, max(OWASP_ARGON2_MIN_MEMORY_KIB))
        least_memory = OWASP_ARGON2_MIN_MEMORY_KIB[passes]
        if self.env == "prod" and self.argon2_memory_cost_kib < least_memory:
            raise ValueError(
                f"Argon2 cost below OWASP's in prod: with ARGON2_TIME_COST="
                f"{self.argon2_time_cost}, ARGON2_MEMORY_COST_KIB must be at least {least_memory}"
            )
        return self

    @model_validator(mode="after")
    def _check_issuer(self) -> "Settings":
        if self.env == "prod":
            issuer = self.jwt_issuer.strip()
            host = urlsplit(issuer).hostname or ""
            if not issuer.startswith("https://") or host in LOCAL_HOSTS:
                # The default (http://localhost:8001) left in place would put a localhost `iss`
                # into every production token, and vendor-api could not be pointed at it.
                raise ValueError("JWT_ISSUER must be this service's public https URL in prod")
        return self


@lru_cache
def get_settings() -> Settings:
    return Settings()
