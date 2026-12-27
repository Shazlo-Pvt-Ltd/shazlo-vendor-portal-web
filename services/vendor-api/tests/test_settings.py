import base64
import json
import re
from collections.abc import Callable
from pathlib import Path

import pytest
from pydantic import ValidationError

from vendor_api.admin_app import check_admin_settings
from vendor_api.app import check_seller_settings
from vendor_api.core.settings import Settings
from vendor_api.db.roles import PUBLISHED_PASSWORDS

REPOSITORY = Path(__file__).resolve().parents[3]

# What prod needs besides email: where admin tokens come from (identity-api), over https.
# Payout numbers are sealed with these in prod (#265). Every prod construction below spreads
# PROD_IDENTITY, so they ride along with it.
PROD_PAYOUT = {
    "payout_encryption_keys": json.dumps({"2026-11": base64.b64encode(b"p" * 32).decode()}),
    "payout_encryption_kid": "2026-11",
}
PROD_IDENTITY = {
    "identity_jwks_url": "https://identity.shazlo.store/.well-known/jwks.json",
    "identity_issuer": "https://identity.shazlo.store",
    "jwt_issuer": "https://vendor-api.shazlo.store",
    "cors_allowed_origins": "https://vendors.shazlo.store",
    "admin_cors_allowed_origins": "https://vendor-admin.shazlo.store,https://one.shazlo.store",
    **PROD_PAYOUT,
}


@pytest.fixture(autouse=True)
def dev_environment(monkeypatch: pytest.MonkeyPatch) -> None:
    """ENV has no default: these tests run as dev unless they say otherwise."""
    monkeypatch.setenv("ENV", "dev")


def make(**overrides: object) -> Settings:
    values: dict[str, object] = {
        "database_url": "postgresql://u:p@localhost/db?sslmode=verify-full",  # prod needs the mode
        "redis_url": "redis://localhost:6379/0",
    }
    values.update(overrides)
    return Settings(_env_file=None, **values)  # type: ignore[arg-type]


def test_missing_required_settings_fail_fast(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("DATABASE_URL", raising=False)
    monkeypatch.delenv("REDIS_URL", raising=False)
    with pytest.raises(ValidationError) as exc:
        Settings(_env_file=None)
    missing = {error["loc"][0] for error in exc.value.errors()}
    assert missing == {"database_url", "redis_url"}


def test_env_has_no_default(monkeypatch: pytest.MonkeyPatch) -> None:
    """A deploy that forgets ENV refuses to start instead of running as dev."""
    monkeypatch.delenv("ENV")
    with pytest.raises(ValidationError) as exc:
        make()
    assert [(e["loc"], e["type"]) for e in exc.value.errors()] == [(("env",), "missing")]


def test_defaults() -> None:
    s = make()
    assert s.env == "dev"
    assert s.cors_allowed_origins == ["http://localhost:5174"]
    assert s.cookie_secure is True
    assert s.cookie_samesite == "strict"
    assert not hasattr(s, "cookie_domain")  # host-only cookies: no Domain setting
    assert s.jwt_issuer == "http://localhost:8002"


def test_cors_origins_are_comma_separated(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("CORS_ALLOWED_ORIGINS", "https://a.example, https://b.example ,")
    assert make().cors_allowed_origins == ["https://a.example", "https://b.example"]


def test_environment_overrides(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("COOKIE_SAMESITE", "lax")
    monkeypatch.setenv("ENV", "prod")
    # Production must be able to send email, over TLS, with links to an https portal.
    monkeypatch.setenv("EMAIL_BACKEND", "smtp")
    monkeypatch.setenv("SMTP_HOST", "smtp.provider.example")
    monkeypatch.setenv("PORTAL_BASE_URL", "https://vendors.shazlo.store")
    monkeypatch.setenv("RATE_LIMIT_HMAC_KEY", "k" * 32)  # required in prod
    monkeypatch.setenv("IDENTITY_JWKS_URL", PROD_IDENTITY["identity_jwks_url"])
    monkeypatch.setenv("IDENTITY_ISSUER", PROD_IDENTITY["identity_issuer"])
    monkeypatch.setenv("JWT_ISSUER", PROD_IDENTITY["jwt_issuer"])
    monkeypatch.setenv("PAYOUT_ENCRYPTION_KEYS", PROD_PAYOUT["payout_encryption_keys"])
    monkeypatch.setenv("PAYOUT_ENCRYPTION_KID", PROD_PAYOUT["payout_encryption_kid"])
    s = make()
    assert s.cookie_samesite == "lax"
    assert s.env == "prod"


@pytest.mark.parametrize(
    "scheme", ["postgresql://", "postgresql+asyncpg://", "postgresql+psycopg://"]
)
def test_every_postgres_scheme_is_accepted(scheme: str) -> None:
    assert make(database_url=scheme + "u:p@localhost/db").database_url.startswith(scheme)


@pytest.mark.parametrize(
    "overrides",
    [
        {"database_url": "mysql://x"},
        {"redis_url": "http://localhost"},
        {"env": "staging"},
        {"cors_allowed_origins": ["*"]},
        {"cookie_samesite": "none", "cookie_secure": False},
    ],
)
def test_invalid_values_are_rejected(overrides: dict[str, object]) -> None:
    with pytest.raises(ValidationError):
        make(**overrides)


def test_samesite_none_is_fine_with_secure() -> None:
    assert make(cookie_samesite="none", cookie_secure=True).cookie_samesite == "none"


def test_jwt_settings_defaults(settings: Settings) -> None:
    assert settings.jwt_keys_dir is None
    assert settings.jwt_signing_kid is None
    assert settings.access_token_ttl_seconds == 900


@pytest.mark.parametrize("seconds", [0, -1, 3601])
def test_access_token_lifetime_is_bounded(
    settings: Settings, override: Callable[..., Settings], seconds: int
) -> None:
    with pytest.raises(ValidationError):
        override(settings, access_token_ttl_seconds=seconds)


# --- Email -------------------------------------------------------------------------------


def test_email_defaults_send_nothing_and_point_at_the_local_portal() -> None:
    s = make()
    assert s.email_backend == "console"
    assert s.smtp_host is None
    assert s.smtp_password is None
    assert s.portal_base_url == "http://localhost:5174"
    assert s.email_send_attempts == 3


def test_the_smtp_password_is_a_secret() -> None:
    s = make(smtp_user="mailer", smtp_password="hunter2-very-secret")  # noqa: S106
    assert s.smtp_password is not None
    assert "hunter2" not in repr(s)
    assert "hunter2" not in str(s.model_dump())


def test_the_portal_base_url_loses_its_trailing_slash() -> None:
    assert make(portal_base_url="https://vendors.shazlo.store/").portal_base_url == (
        "https://vendors.shazlo.store"
    )


@pytest.mark.parametrize(
    "overrides",
    [
        {"portal_base_url": "vendors.shazlo.store"},
        {"portal_base_url": "ftp://vendors.shazlo.store"},
        {"portal_base_url": "https://vendors.shazlo.store/#x"},
        {"email_from": "no-at-sign"},
        {"email_from": "a@b.c\nBcc: x@y.z"},
        {"email_backend": "smtp"},  # no host
        {"smtp_user": "mailer"},  # user without password
        {"smtp_password": "secret-without-user"},
        {"email_send_attempts": 0},
        {"smtp_port": 0},
        {"smtp_security": "tls"},
    ],
)
def test_invalid_email_settings_are_rejected(overrides: dict[str, object]) -> None:
    with pytest.raises(ValidationError):
        make(**overrides)


@pytest.mark.parametrize(
    "overrides",
    [
        {},  # the console backend sends nothing
        {"email_backend": "smtp", "smtp_host": "h", "smtp_security": "none"},
        {"email_backend": "smtp", "smtp_host": "h", "portal_base_url": "http://plain.example"},
    ],
    ids=["console", "no-tls", "http-portal"],
)
def test_prod_refuses_unsafe_email_settings(overrides: dict[str, object]) -> None:
    values = {
        "portal_base_url": "https://vendors.shazlo.store",
        "rate_limit_hmac_key": "k" * 32,  # so the email settings are what is refused
        **PROD_IDENTITY,
        **overrides,
    }
    with pytest.raises(ValidationError, match="EMAIL_BACKEND|SMTP_SECURITY|PORTAL_BASE_URL"):
        make(env="prod", **values)


def test_prod_accepts_smtp_over_tls_with_an_https_portal() -> None:
    s = make(
        env="prod",
        email_backend="smtp",
        smtp_host="smtp.provider.example",
        smtp_user="mailer",
        smtp_password="s3cret-value",  # noqa: S106
        portal_base_url="https://vendors.shazlo.store",
        rate_limit_hmac_key="k" * 32,
        **PROD_IDENTITY,
    )
    assert s.smtp_security == "starttls"


def test_session_defaults_and_bounds() -> None:
    s = make()
    assert (s.refresh_token_ttl_days, s.refresh_family_max_days) == (7, 30)
    assert s.refresh_reuse_grace_seconds == 10
    assert make(refresh_reuse_grace_seconds=0).refresh_reuse_grace_seconds == 0
    for seconds in (-1, 61):
        with pytest.raises(ValidationError):
            make(refresh_reuse_grace_seconds=seconds)


# --- Rate limits -------------------------------------------------------------------------


def test_rate_limit_defaults() -> None:
    s = make()
    assert (s.rate_limit_login_email.limit, s.rate_limit_login_email.window_seconds) == (5, 900)
    assert (s.rate_limit_signup_ip.limit, s.rate_limit_signup_ip.window_seconds) == (10, 3600)
    assert (s.rate_limit_signup_email.limit, s.rate_limit_signup_email.window_seconds) == (3, 3600)
    assert s.rate_limit_ipv6_prefix == 64
    assert s.trusted_proxies == []
    # Endpoints that check a password or send email fail closed; the rest fail open.
    assert set(s.rate_limit_fail_closed) == {
        "login",
        "signup",
        "verify_email",  # it checks the sign-up password
        "resend_verification",
        "forgot_password",
        "change_password",
        "staff_invite",
    }
    assert "refresh" not in s.rate_limit_fail_closed
    assert "set_password" not in s.rate_limit_fail_closed


def test_rate_limits_come_from_the_environment(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("RATE_LIMIT_SIGNUP_IP", "3/10")
    monkeypatch.setenv("RATE_LIMIT_FAIL_CLOSED", "login, refresh")
    monkeypatch.setenv("TRUSTED_PROXIES", "10.0.0.0/8, 192.168.1.5/32")
    s = make()
    assert (s.rate_limit_signup_ip.limit, s.rate_limit_signup_ip.window_seconds) == (3, 10)
    assert s.rate_limit_fail_closed == ["login", "refresh"]
    assert s.trusted_proxies == ["10.0.0.0/8", "192.168.1.5/32"]


@pytest.mark.parametrize(
    "overrides",
    [
        {"rate_limit_signup_ip": "5"},
        {"rate_limit_signup_ip": "0/60"},
        {"rate_limit_signup_ip": "5/0"},
        {"rate_limit_signup_ip": "many/60"},
        {"rate_limit_fail_closed": ["logn"]},
        {"trusted_proxies": ["not-a-network"]},
        {"rate_limit_hmac_key": "short"},  # a short key is refused outside prod too
        {"rate_limit_ipv6_prefix": 0},
        {"rate_limit_ipv6_prefix": 129},
    ],
    ids=str,
)
def test_invalid_rate_limit_settings_are_rejected(overrides: dict[str, object]) -> None:
    with pytest.raises(ValidationError):
        make(**overrides)


def test_the_hmac_key_is_never_short_and_the_seller_app_needs_it_in_prod() -> None:
    """Only the seller app rate-limits (ADR 0011): in prod an unset key stays unset, so the admin
    app and the worker run without it, and the seller app refuses to start."""
    prod = {
        "env": "prod",
        "email_backend": "smtp",
        "smtp_host": "smtp.provider.example",
        "portal_base_url": "https://vendors.shazlo.store",
        **PROD_IDENTITY,
    }
    with pytest.raises(ValidationError, match="RATE_LIMIT_HMAC_KEY"):
        make(**prod, rate_limit_hmac_key="x" * 31)
    for unset in (None, "", "   "):
        settings = make(**prod, rate_limit_hmac_key=unset)
        assert settings.rate_limit_hmac_key is None
        with pytest.raises(RuntimeError, match="RATE_LIMIT_HMAC_KEY"):
            check_seller_settings(settings)
        check_admin_settings(settings)  # the admin app does not need it
    accepted = make(**prod, rate_limit_hmac_key="x" * 32).rate_limit_hmac_key
    assert accepted is not None
    assert accepted.get_secret_value() == "x" * 32


def test_outside_prod_each_process_gets_its_own_key_and_it_is_a_secret() -> None:
    first, second = make(), make()
    assert first.rate_limit_hmac_key is not None
    assert second.rate_limit_hmac_key is not None
    assert (
        first.rate_limit_hmac_key.get_secret_value()
        != second.rate_limit_hmac_key.get_secret_value()
    )
    assert len(first.rate_limit_hmac_key.get_secret_value()) == 64
    assert first.rate_limit_hmac_key.get_secret_value() not in repr(first)
    assert make(rate_limit_hmac_key="").rate_limit_hmac_key is not None  # empty counts as unset


def test_link_lifetimes() -> None:
    s = make()
    assert s.invite_token_ttl_minutes == 24 * 60  # invites: 24 hours
    assert s.reset_token_ttl_minutes == 60  # resets: 1 hour
    assert make(reset_token_ttl_minutes=5).reset_token_ttl_minutes == 5
    for name, value in (
        ("invite_token_ttl_minutes", 4),
        ("invite_token_ttl_minutes", 14 * 24 * 60 + 1),
        ("reset_token_ttl_minutes", 4),
        ("reset_token_ttl_minutes", 24 * 60 + 1),
    ):
        with pytest.raises(ValidationError):
            make(**{name: value})


# --- identity-api (admin tokens) ---------------------------------------------------------


def test_admin_auth_is_off_unless_configured() -> None:
    s = make()
    assert (s.identity_jwks_url, s.identity_issuer) == (None, None)
    # Empty counts as unset (a line copied from .env.example).
    blank = make(identity_jwks_url="  ", identity_issuer="")
    assert (blank.identity_jwks_url, blank.identity_issuer) == (None, None)


def test_the_two_identity_settings_go_together() -> None:
    with pytest.raises(ValidationError, match="go together"):
        make(identity_jwks_url="https://identity.test/.well-known/jwks.json")
    with pytest.raises(ValidationError, match="go together"):
        make(identity_issuer="https://identity.test")


def test_dev_may_use_plain_http_for_a_compose_hostname() -> None:
    s = make(
        identity_jwks_url="http://identity-api:8001/.well-known/jwks.json",
        identity_issuer="http://localhost:8001",
    )
    assert s.identity_jwks_url is not None


@pytest.mark.parametrize("env", ["test", "prod"])
def test_outside_dev_the_jwks_url_must_be_https(env: str) -> None:
    extra: dict[str, object] = {
        "email_backend": "smtp",
        "smtp_host": "smtp.provider.example",
        "portal_base_url": "https://vendors.shazlo.store",
        "rate_limit_hmac_key": "k" * 32,
    }
    for url in (
        "http://identity.test/jwks",
        "http://127.0.0.1:8001/jwks",
        "ftp://x/jwks",
        "nohost",
    ):
        with pytest.raises(ValidationError, match="IDENTITY_JWKS_URL"):
            make(
                env=env,
                identity_jwks_url=url,
                identity_issuer="https://identity.test",
                jwt_issuer="https://vendor-api.test",
                **extra,
            )


def test_only_the_admin_app_needs_the_identity_settings() -> None:
    """The seller app and the worker never verify admin tokens (ADR 0011)."""
    settings = make(
        env="prod",
        jwt_issuer="https://vendor-api.shazlo.store",
        email_backend="smtp",
        smtp_host="smtp.provider.example",
        portal_base_url="https://vendors.shazlo.store",
        rate_limit_hmac_key="k" * 32,
    )
    assert settings.identity_jwks_url is None and settings.identity_issuer is None
    with pytest.raises(RuntimeError, match="IDENTITY_JWKS_URL"):
        check_admin_settings(settings)


PROD_EMAIL: dict[str, object] = {
    "email_backend": "smtp",
    "smtp_host": "smtp.provider.example",
    "portal_base_url": "https://vendors.shazlo.store",
    "rate_limit_hmac_key": "k" * 32,
}


@pytest.mark.parametrize(
    "issuer",
    [
        "http://localhost:8002",
        "https://localhost:8002",
        "https://127.0.0.1",
        "http://vendor.example",
    ],
)
def test_prod_needs_a_public_https_issuer(issuer: str) -> None:
    with pytest.raises(ValidationError, match="JWT_ISSUER"):
        make(env="prod", **PROD_EMAIL, **{**PROD_IDENTITY, "jwt_issuer": issuer})


def test_the_issuer_must_differ_from_identity_apis() -> None:
    with pytest.raises(ValidationError, match="JWT_ISSUER must differ"):
        make(
            identity_jwks_url="http://identity-api:8001/.well-known/jwks.json",
            identity_issuer="http://localhost:8001/",
            jwt_issuer="http://localhost:8001",
        )


def test_prod_refuses_insecure_cookies() -> None:
    with pytest.raises(ValidationError, match="COOKIE_SECURE"):
        make(env="prod", **PROD_EMAIL, **PROD_IDENTITY, cookie_secure=False)
    assert make(env="prod", **PROD_EMAIL, **PROD_IDENTITY).cookie_secure is True


def test_smtp_credentials_are_never_sent_without_tls() -> None:
    with pytest.raises(ValidationError, match="SMTP_SECURITY"):
        make(
            email_backend="smtp",
            smtp_host="mailpit",
            smtp_security="none",
            smtp_user="mailer",
            smtp_password="s3cret-value",  # noqa: S106
        )
    assert make(email_backend="smtp", smtp_host="mailpit", smtp_security="none").smtp_user is None


# --- Cloudinary --------------------------------------------------------------------------

CLOUDINARY = {
    "cloudinary_cloud_name": "demo",
    "cloudinary_api_key": "123456",
    "cloudinary_api_secret": "a-secret",
}


def test_cloudinary_is_optional_and_off_by_default() -> None:
    s = make()
    assert (s.cloudinary_cloud_name, s.cloudinary_api_key, s.cloudinary_api_secret) == (
        None,
        None,
        None,
    )
    assert s.cloudinary_root_folder == "shazlo"
    assert s.cloudinary_upload_preset is None
    assert s.upload_max_bytes == 10 * 1024 * 1024


def test_cloudinary_credentials_work_together_and_the_secret_stays_secret() -> None:
    s = make(**CLOUDINARY)
    assert s.cloudinary_cloud_name == "demo"
    assert s.cloudinary_api_secret is not None
    assert s.cloudinary_api_secret.get_secret_value() == "a-secret"
    assert "a-secret" not in repr(s)


@pytest.mark.parametrize("missing", list(CLOUDINARY))
def test_cloudinary_credentials_all_or_none(missing: str) -> None:
    partial = {k: v for k, v in CLOUDINARY.items() if k != missing}
    with pytest.raises(ValidationError, match="go together"):
        make(**partial)


def test_blank_cloudinary_values_copied_from_the_example_file_mean_not_set() -> None:
    s = make(cloudinary_cloud_name="", cloudinary_api_key=" ", cloudinary_api_secret="")
    assert s.cloudinary_cloud_name is None and s.cloudinary_api_secret is None


@pytest.mark.parametrize("name", ["has space", "a/b", "demo.cloud", "x;y"])
def test_a_cloud_name_with_odd_characters_is_refused(name: str) -> None:
    with pytest.raises(ValidationError, match="CLOUDINARY_CLOUD_NAME"):
        make(**{**CLOUDINARY, "cloudinary_cloud_name": name})


@pytest.mark.parametrize(
    ("folder", "expected"),
    [("shazlo", "shazlo"), ("/shazlo/staging/", "shazlo/staging"), (" dev_1 ", "dev_1")],
)
def test_the_root_folder_is_normalised(folder: str, expected: str) -> None:
    assert make(cloudinary_root_folder=folder).cloudinary_root_folder == expected


@pytest.mark.parametrize("folder", ["", "/", "Shazlo", "a//b", "../up", "a b", "a/../b"])
def test_a_root_folder_that_could_escape_or_clash_is_refused(folder: str) -> None:
    with pytest.raises(ValidationError, match="CLOUDINARY_ROOT_FOLDER"):
        make(cloudinary_root_folder=folder)


@pytest.mark.parametrize("size", [0, -1, 100 * 1024 * 1024 + 1])
def test_the_upload_size_limit_has_sane_bounds(size: int) -> None:
    with pytest.raises(ValidationError):
        make(upload_max_bytes=size)


def test_asset_registration_is_limited_per_user_and_fails_open_like_signing() -> None:
    # Each registration may cost a call to the image host's account-wide Admin API quota. The
    # budget covers a user's signatures (600 an hour) and the portal's retries of each (up to 4).
    s = make()
    rule = s.rate_limit_asset_register_user
    assert (rule.limit, rule.window_seconds) == (2400, 3600)
    assert "asset_register" not in s.rate_limit_fail_closed
    both = make(rate_limit_fail_closed=["asset_sign", "asset_register"])
    assert both.rate_limit_fail_closed == ["asset_sign", "asset_register"]


def test_asset_sign_is_a_known_rate_limited_endpoint() -> None:
    s = make(rate_limit_fail_closed=["asset_sign"])
    assert s.rate_limit_fail_closed == ["asset_sign"]
    assert (s.rate_limit_asset_sign_user.limit, s.rate_limit_asset_sign_user.window_seconds) == (
        600,
        3600,
    )


# --- Bulk import -------------------------------------------------------------------------


def test_the_import_limits_have_defaults_and_bounds() -> None:
    s = make()
    assert (s.import_max_bytes, s.import_max_rows) == (2 * 1024 * 1024, 1000)
    rule = s.rate_limit_bulk_import_vendor
    assert (rule.limit, rule.window_seconds) == (10, 3600)
    bad_values: list[dict[str, int]] = [
        {"import_max_bytes": 0},
        {"import_max_bytes": 20 * 1024 * 1024 + 1},
        {"import_max_rows": 0},
        {"import_max_rows": 5001},
    ]
    for bad in bad_values:
        with pytest.raises(ValidationError):
            make(**bad)


def test_bulk_import_is_a_known_rate_limited_endpoint() -> None:
    assert make(rate_limit_fail_closed=["bulk_import"]).rate_limit_fail_closed == ["bulk_import"]


def test_order_writes_are_a_known_rate_limited_endpoint() -> None:
    assert make(rate_limit_fail_closed=["order_write"]).rate_limit_fail_closed == ["order_write"]


def test_vendor_writes_are_limited_generously_and_fail_open() -> None:
    s = make()
    for rule in (s.rate_limit_product_write_vendor, s.rate_limit_store_write_vendor):
        # Short windows: the portal holds a refused save until `Retry-After`.
        assert rule.window_seconds <= 60 <= rule.limit
    writes = ["product_write", "store_write"]
    assert not set(writes) & set(s.rate_limit_fail_closed)
    assert make(rate_limit_fail_closed=writes).rate_limit_fail_closed == writes


# --- Central app signing -----------------------------------------------------------------

SECRET = "s" * 40
CENTRAL = {
    "central_publishing_enabled": True,
    "central_api_url": "https://central.shazlo.store/",
    "central_signing_key_id": "k1",
    "central_signing_secret": SECRET,
}


def test_publishing_is_off_by_default_and_needs_nothing() -> None:
    s = make()
    assert s.central_publishing_enabled is False
    assert s.central_api_url is None


def test_publishing_needs_url_key_id_and_secret() -> None:
    assert make(**CENTRAL).central_api_url == "https://central.shazlo.store"
    for missing in ("central_api_url", "central_signing_key_id", "central_signing_secret"):
        with pytest.raises(ValidationError, match="CENTRAL_PUBLISHING_ENABLED needs"):
            make(**{**CENTRAL, missing: ""})


def test_blank_values_mean_not_set() -> None:
    s = make(central_api_url="", central_signing_key_id=" ", central_signing_secret="")
    assert (s.central_api_url, s.central_signing_key_id, s.central_signing_secret) == (
        None,
        None,
        None,
    )


@pytest.mark.parametrize("key_id", ["k 1", "-k1", "k" * 65, "k1\r\nX-Injected: 1"])
def test_a_bad_signing_key_id_is_refused_at_startup(key_id: str) -> None:
    # It is sent as the X-Shazlo-Key-Id header, so it must fail here, not on the first publish.
    with pytest.raises(ValidationError, match="CENTRAL_SIGNING_KEY_ID"):
        make(**{**CENTRAL, "central_signing_key_id": key_id})


def test_a_short_signing_secret_is_refused() -> None:
    with pytest.raises(ValidationError, match="at least 32 characters"):
        make(**{**CENTRAL, "central_signing_secret": "short"})


@pytest.mark.parametrize(
    "url",
    [
        "ftp://central.shazlo.store",
        "https://",
        "https://user:pw@central.shazlo.store",
        "https://central.shazlo.store/?a=1",
        "https://central.shazlo.store/#x",
    ],
)
def test_a_bad_central_url_is_refused(url: str) -> None:
    with pytest.raises(ValidationError):
        make(**{**CENTRAL, "central_api_url": url})


def test_the_central_url_is_https_outside_dev() -> None:
    http = {**CENTRAL, "central_api_url": "http://central.internal"}
    assert make(**http).central_api_url == "http://central.internal"
    with pytest.raises(ValidationError, match="https outside dev"):
        make(**{**http, "env": "test"})


def test_the_signing_secret_is_not_printed() -> None:
    assert SECRET not in repr(make(**CENTRAL))


def published_secrets() -> list[str]:
    """The signing secrets written in the repository: compose's default for the stub receiver
    (also in .env.example and the stub's own settings) and the contract's test vector."""
    compose = (REPOSITORY / "docker-compose.yml").read_text(encoding="utf-8")
    contract = (REPOSITORY / "docs" / "adr" / "0003-contract" / "README.md").read_text(
        encoding="utf-8"
    )
    found = [
        re.search(r"CENTRAL_SIGNING_SECRET:-([^}]+)\}", compose),
        re.search(r"^secret:\s+(\S+)$", contract, re.MULTILINE),
    ]
    return [match.group(1) for match in found if match is not None]


def test_the_repository_holds_two_signing_secrets() -> None:
    assert len(published_secrets()) == 2


@pytest.mark.parametrize("secret", published_secrets())
def test_prod_refuses_a_signing_secret_published_in_the_repository(secret: str) -> None:
    published = {**CENTRAL, "central_signing_secret": secret}
    assert make(**published).central_signing_secret is not None  # fine for local work
    with pytest.raises(ValidationError, match="CENTRAL_SIGNING_SECRET") as refused:
        make(env="prod", **PROD_EMAIL, **PROD_IDENTITY, **published)
    assert secret not in str(refused.value)
    # Not even with publishing off: the secret would still be set for when it is turned on.
    with pytest.raises(ValidationError, match="CENTRAL_SIGNING_SECRET"):
        make(env="prod", **PROD_EMAIL, **PROD_IDENTITY, central_signing_secret=f" {secret} ")


def test_prod_takes_a_signing_secret_of_its_own() -> None:
    prod = make(env="prod", **PROD_EMAIL, **PROD_IDENTITY, **CENTRAL)
    assert prod.central_signing_secret is not None


# --- Argon2 cost ---------------------------------------------------------------------------------


# OWASP's Argon2id settings, each as strong as the others: memory in KiB and passes, one lane.
OWASP_ARGON2 = [(47_104, 1), (19_456, 2), (12_288, 3), (9_216, 4), (7_168, 5)]


def argon2(memory: int, passes: int, lanes: int = 1) -> Settings:
    return make(
        env="prod",
        **PROD_EMAIL,
        **PROD_IDENTITY,
        argon2_memory_cost_kib=memory,
        argon2_time_cost=passes,
        argon2_parallelism=lanes,
    )


@pytest.mark.parametrize(("memory", "passes"), OWASP_ARGON2)
def test_prod_takes_any_of_owasps_settings_and_stronger_ones(memory: int, passes: int) -> None:
    for stronger in ((memory, passes), (memory * 2, passes), (memory, passes + 1)):
        settings = argon2(*stronger)
        assert (settings.argon2_memory_cost_kib, settings.argon2_time_cost) == stronger


@pytest.mark.parametrize(
    ("memory", "passes"),
    [
        (19, 2),
        (47_103, 1),
        (19_455, 2),
        (12_287, 3),
        (9_215, 4),
        (7_167, 5),
        (7_167, 10),
        (65_536, 0),
    ],
)
def test_prod_refuses_a_cost_under_every_owasp_setting(memory: int, passes: int) -> None:
    # A typo here (19 for 19456) would weaken every password at its next login: a hash is redone
    # whenever the settings differ from the ones it was made with.
    with pytest.raises(ValidationError, match="ARGON2_MEMORY_COST_KIB and ARGON2_TIME_COST"):
        argon2(memory, passes)


def test_prod_needs_at_least_one_lane() -> None:
    with pytest.raises(ValidationError, match="ARGON2_PARALLELISM"):
        argon2(19_456, 2, lanes=0)


def test_prod_takes_the_baseline_and_more_and_tests_may_go_lower() -> None:
    baseline = make(env="prod", **PROD_EMAIL, **PROD_IDENTITY)
    assert (
        baseline.argon2_memory_cost_kib,
        baseline.argon2_time_cost,
        baseline.argon2_parallelism,
    ) == (19_456, 2, 1)
    stronger = make(
        env="prod", **PROD_EMAIL, **PROD_IDENTITY, argon2_memory_cost_kib=65_536, argon2_time_cost=3
    )
    assert stronger.argon2_memory_cost_kib == 65_536
    # The tests hash with tiny costs to stay fast.
    assert make(env="test", argon2_memory_cost_kib=8, argon2_time_cost=1).argon2_time_cost == 1


def test_the_signer_is_built_from_the_settings() -> None:
    from vendor_api.core.security import central_request_signer

    assert central_request_signer(make()) is None
    signer = central_request_signer(make(**CENTRAL), lambda: 1792750800)
    assert signer is not None
    headers = signer.headers("POST", b"/internal/v1/events", b"{}")
    assert headers["X-Shazlo-Key-Id"] == "k1"
    assert headers["X-Shazlo-Timestamp"] == "1792750800"
    assert headers["X-Shazlo-Signature"].startswith("v2=")


def test_outbox_events_are_on_by_default_and_cannot_be_off_while_sending_is_on() -> None:
    assert make().outbox_events_enabled is True
    assert make(outbox_events_enabled=False).outbox_events_enabled is False
    sending = {
        "central_publishing_enabled": True,
        "central_api_url": "https://central.example",
        "central_signing_key_id": "key-1",
        "central_signing_secret": "s" * 32,
    }
    assert make(**sending).central_publishing_enabled is True
    with pytest.raises(ValidationError, match="OUTBOX_EVENTS_ENABLED"):
        make(outbox_events_enabled=False, **sending)


# --- A refusal never repeats what it was given --------------------------------------------------


def test_a_rejected_value_is_not_printed_so_a_password_does_not_reach_the_log() -> None:
    password = "Sup3rSecretPassw0rd"
    with pytest.raises(ValidationError) as exc:
        # `postgres://` for `postgresql://`: a common slip, and the URL holds a password.
        make(database_url=f"postgres://shazlo:{password}@db.internal:5432/vendor")
    text = str(exc.value)
    assert "database_url" in text and "must start with" in text  # the name and the reason
    assert "Sup3rS" not in text and "db.internal" not in text


def test_a_refusal_across_several_settings_does_not_print_any_of_them() -> None:
    secret = "Hunter2-central-secret-0123456789abcdef"
    with pytest.raises(ValidationError) as exc:
        make(
            central_publishing_enabled=True,
            central_api_url="https://shazlo:UrlPassw0rd@central.example",
            central_signing_key_id="k1",
            central_signing_secret=secret,
            database_url="postgresql://shazlo:DbPassw0rd@db.internal/vendor",
        )
    text = str(exc.value)
    assert "CENTRAL_API_URL must not hold credentials" in text
    for private in ("UrlPassw0rd", "DbPassw0rd", secret, "db.internal"):
        assert private not in text


# --- payout encryption keys (#265) -----------------------------------------------------------


def test_only_the_seller_app_needs_the_payout_keys_in_prod() -> None:
    """The admin app reads payout details masked and the worker never touches them (ADR 0011):
    in prod unset keys stay unset, and only the seller app refuses to start."""
    prod = {**PROD_EMAIL, **PROD_IDENTITY}
    del prod["payout_encryption_keys"], prod["payout_encryption_kid"]
    settings = make(env="prod", **prod)
    assert settings.payout_encryption_keys is None and settings.payout_encryption_kid is None
    with pytest.raises(RuntimeError, match="PAYOUT_ENCRYPTION_KEYS"):
        check_seller_settings(settings)
    check_admin_settings(settings)
    assert make(env="prod", **PROD_EMAIL, **PROD_IDENTITY).payout_encryption_kid == "2026-11"


def test_outside_prod_a_random_payout_key_is_made() -> None:
    one, two = make(), make()
    assert one.payout_encryption_kid == "ephemeral"
    assert one.payout_encryption_keys is not None and two.payout_encryption_keys is not None
    assert (
        one.payout_encryption_keys.get_secret_value()
        != two.payout_encryption_keys.get_secret_value()
    )


def test_an_empty_payout_key_setting_means_unset() -> None:
    assert make(payout_encryption_keys="  ").payout_encryption_kid == "ephemeral"


@pytest.mark.parametrize(
    ("overrides", "message"),
    [
        ({"payout_encryption_kid": "k1"}, "PAYOUT_ENCRYPTION_KID is set but"),
        ({"payout_encryption_keys": PROD_PAYOUT["payout_encryption_keys"]}, "KID is required"),
        ({**PROD_PAYOUT, "payout_encryption_kid": "other"}, "must name a key"),
        ({**PROD_PAYOUT, "payout_encryption_keys": "not json"}, "JSON object"),
        (
            {**PROD_PAYOUT, "payout_encryption_keys": json.dumps({"2026-11": "c2hvcnQ="})},
            "32 bytes",
        ),
    ],
)
def test_bad_payout_key_settings_are_refused(overrides: dict[str, object], message: str) -> None:
    with pytest.raises(ValidationError, match=message):
        make(**overrides)


def test_payout_keys_never_show_in_the_settings_repr() -> None:
    settings = make(env="prod", **PROD_EMAIL, **PROD_IDENTITY)
    key = json.loads(PROD_PAYOUT["payout_encryption_keys"])["2026-11"]
    assert key not in repr(settings)
    assert key not in str(settings.model_dump())


# --- admin app origins (ADR 0011) ------------------------------------------------------------


def test_admin_origins_default_to_the_module_and_the_shell_in_dev() -> None:
    assert make().admin_cors_allowed_origins == ["http://localhost:5193", "http://localhost:5192"]
    parsed = make(admin_cors_allowed_origins=" https://a.test , https://b.test:8443 ")
    assert parsed.admin_cors_allowed_origins == ["https://a.test", "https://b.test:8443"]


@pytest.mark.parametrize(
    "origin",
    ["*", "https://a.test/", "https://a.test/path", "https://a.test?x=1", "ftp://a.test", "a.test"],
)
def test_an_admin_origin_is_an_exact_origin(origin: str) -> None:
    with pytest.raises(ValidationError, match="admin origin"):
        make(admin_cors_allowed_origins=origin)


def test_the_admin_app_refuses_plain_http_origins_in_prod() -> None:
    prod = {**PROD_EMAIL, **PROD_IDENTITY}
    check_admin_settings(make(env="prod", **prod))
    plain = make(env="prod", **{**prod, "admin_cors_allowed_origins": "http://one.shazlo.store"})
    with pytest.raises(RuntimeError, match="ADMIN_CORS_ALLOWED_ORIGINS"):
        check_admin_settings(plain)
    check_seller_settings(plain)  # the seller app does not read them


# --- the portal's origins, proxies and passwords ----------------------------------------------


@pytest.mark.parametrize("origin", ["*", "null", "https://vendors.test/path", "vendors.test"])
def test_a_portal_origin_is_an_exact_origin(origin: str) -> None:
    with pytest.raises(ValidationError, match="origin"):
        make(cors_allowed_origins=origin)


@pytest.mark.parametrize("origins", ["http://vendors.test", "https://localhost:5174", "", None])
def test_the_seller_app_refuses_origins_that_are_not_public_https_in_prod(
    origins: str | None,
) -> None:
    prod = {**PROD_EMAIL, **PROD_IDENTITY, "rate_limit_hmac_key": "k" * 32}
    check_seller_settings(make(env="prod", **prod))
    del prod["cors_allowed_origins"]
    if origins is not None:  # None: the default, localhost
        prod["cors_allowed_origins"] = origins
    settings = make(env="prod", **prod)
    with pytest.raises(RuntimeError, match="CORS_ALLOWED_ORIGINS"):
        check_seller_settings(settings)
    check_admin_settings(settings)  # the admin app does not read them


@pytest.mark.parametrize("network", ["0.0.0.0/0", "0.0.0.0/1", "::/0"])
def test_prod_refuses_a_proxy_network_that_takes_in_the_clients(network: str) -> None:
    prod = {**PROD_EMAIL, **PROD_IDENTITY}
    with pytest.raises(ValidationError, match="too wide"):
        make(env="prod", **prod, trusted_proxies=f"10.0.0.0/8,{network}")
    make(env="prod", **prod, trusted_proxies="10.0.0.0/8")


def test_a_password_minimum_that_is_a_typo_is_refused() -> None:
    prod = {**PROD_EMAIL, **PROD_IDENTITY}
    for wrong in (0, 129):
        with pytest.raises(ValidationError, match="password_min_length"):
            make(password_min_length=wrong)
    with pytest.raises(ValidationError, match="at least 12"):
        make(env="prod", **prod, password_min_length=1)
    assert make(env="prod", **prod, password_min_length=16).password_min_length == 16
    assert make(password_min_length=8).password_min_length == 8


# --- TLS to Postgres ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "query", ["", "?sslmode=prefer", "?sslmode=require", "?sslmode=verify-ca", "?ssl=require"]
)
def test_prod_needs_a_database_url_that_verifies_the_server(query: str) -> None:
    password = "DbPassw0rd"  # apart from the URL, which the secret scan would report
    url = f"postgresql://u:{password}@db.example.com/db{query}"
    assert make(database_url=url).database_url == url  # fine for local work
    with pytest.raises(ValidationError, match="sslmode=verify-full") as refused:
        make(env="prod", **PROD_EMAIL, **PROD_IDENTITY, database_url=url)
    assert password not in str(refused.value)
    verified = "postgresql://u:p@db.example.com/db?sslmode=verify-full&sslrootcert=/run/ca.pem"
    assert (
        make(env="prod", **PROD_EMAIL, **PROD_IDENTITY, database_url=verified).database_url
        == verified
    )


def test_the_tls_opt_out_is_explicit_and_only_for_a_private_database(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("DATABASE_ALLOW_PRIVATE_WITHOUT_TLS", "true")
    socket = "postgresql://u:p@/db?host=/var/run/postgresql"
    assert (
        make(
            env="prod", **PROD_EMAIL, **PROD_IDENTITY, database_url=socket
        ).database_allow_private_without_tls
        is True
    )
    with pytest.raises(ValidationError, match="names another host"):
        make(
            env="prod",
            **PROD_EMAIL,
            **PROD_IDENTITY,
            database_url="postgresql://u:p@db.example.com/db",
        )


@pytest.mark.parametrize("password", sorted(PUBLISHED_PASSWORDS))
def test_prod_refuses_a_database_password_published_in_the_repository(password: str) -> None:
    url = f"postgresql://vendor_seller_app:{password}@db.example.com/vendor?sslmode=verify-full"
    assert make(database_url=url).database_url == url
    with pytest.raises(ValidationError, match="development password") as refused:
        make(env="prod", **PROD_EMAIL, **PROD_IDENTITY, database_url=url)
    assert password not in str(refused.value)
