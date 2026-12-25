import json

import pytest
from pydantic import ValidationError

from identity_api.app import create_app
from identity_api.core.settings import Settings

PROD = {"env": "prod", "jwt_issuer": "https://identity.shazlo.example"}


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
    # The Shazlo One shell's dev server and `vite preview`.
    assert s.cors_allowed_origins == ["http://localhost:5192", "http://localhost:4192"]
    assert s.cookie_secure is True
    assert s.cookie_samesite == "strict"
    assert s.access_token_ttl_seconds == 900
    assert s.exchanged_token_ttl_seconds == 300
    # identity-api tokens come from login and refresh only, never from the token exchange.
    assert "identity-api" not in s.audience_roles
    assert s.refresh_reuse_grace_seconds == 10


def test_cors_origins_are_comma_separated(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("CORS_ALLOWED_ORIGINS", "https://a.example, https://b.example ,")
    s = make()
    assert s.cors_allowed_origins == ["https://a.example", "https://b.example"]


def test_environment_overrides(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("COOKIE_SECURE", "false")
    monkeypatch.setenv("ENV", "test")
    s = make()
    assert s.cookie_secure is False
    assert s.env == "test"


@pytest.mark.parametrize(
    "url",
    [
        "postgresql://u:p@localhost/db",
        "postgresql+asyncpg://u:p@localhost/db",
        "postgresql+psycopg://u:p@localhost/db",
    ],
)
def test_database_url_schemes_are_accepted(url: str) -> None:
    assert make(database_url=url).database_url == url


@pytest.mark.parametrize(
    "overrides",
    [
        {"database_url": "mysql://x"},
        {"redis_url": "http://localhost"},
        {"env": "staging"},
        {"exchanged_token_ttl_seconds": 29},
        {"exchanged_token_ttl_seconds": 901},
        {"refresh_reuse_grace_seconds": -1},
        {"refresh_reuse_grace_seconds": 61},
        {"access_token_ttl_seconds": 0},
        {"access_token_ttl_seconds": -60},
        {"access_token_ttl_seconds": 3601},
    ],
)
def test_invalid_values_are_rejected(overrides: dict[str, object]) -> None:
    with pytest.raises(ValidationError):
        make(**overrides)


@pytest.mark.parametrize(
    "overrides",
    [
        {"database_url": "mysql://identity:hunter2-db-password@db/identity"},
        {"redis_url": "http://:hunter2-redis-password@redis:6379/0"},
        # A model-level check: pydantic's input is then every setting at once.
        {"rate_limit_hmac_key": "hunter2-short-key"},
    ],
    ids=["database-url", "redis-url", "whole-model"],
)
def test_a_rejected_setting_is_not_echoed_in_the_error(overrides: dict[str, object]) -> None:
    """The error is printed when the service fails to start, and a mistyped URL carries its
    password: the error says which setting and why, never the value."""
    with pytest.raises(ValidationError) as exc:
        make(**overrides)
    assert "hunter2" not in str(exc.value)


def test_rate_limit_defaults() -> None:
    s = make()
    assert (s.rate_limit_login_email.limit, s.rate_limit_login_email.window_seconds) == (5, 900)
    global_rule = s.rate_limit_login_email_global
    assert (global_rule.limit, global_rule.window_seconds) == (50, 3600)
    assert s.rate_limit_ipv6_prefix == 64
    assert s.rate_limit_fail_closed == ["login", "change_password"]
    assert s.trusted_proxies == []


def test_rate_limits_come_from_the_environment(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("RATE_LIMIT_LOGIN_IP", "3/10")
    monkeypatch.setenv("RATE_LIMIT_FAIL_CLOSED", "login, refresh,")
    monkeypatch.setenv("TRUSTED_PROXIES", "10.0.0.0/8, 192.168.1.5/32")
    s = make()
    assert (s.rate_limit_login_ip.limit, s.rate_limit_login_ip.window_seconds) == (3, 10)
    assert s.rate_limit_fail_closed == ["login", "refresh"]
    assert s.trusted_proxies == ["10.0.0.0/8", "192.168.1.5/32"]


@pytest.mark.parametrize(
    "overrides",
    [
        {"rate_limit_login_ip": "5"},
        {"rate_limit_login_ip": "0/60"},
        {"rate_limit_login_ip": "5/0"},
        {"rate_limit_login_ip": "many/60"},
        {"rate_limit_fail_closed": ["logn"]},
        {"trusted_proxies": ["not-a-network"]},
        {**PROD},  # no RATE_LIMIT_HMAC_KEY
        {**PROD, "rate_limit_hmac_key": ""},
        {**PROD, "rate_limit_hmac_key": "   "},
        {**PROD, "rate_limit_hmac_key": "x" * 31},
        {"rate_limit_hmac_key": "short"},  # a short key is refused outside prod too
        {"rate_limit_ipv6_prefix": 0},
        {"rate_limit_ipv6_prefix": 129},
    ],
)
def test_invalid_rate_limit_settings_are_rejected(overrides: dict[str, object]) -> None:
    with pytest.raises(ValidationError):
        make(**overrides)


def test_hmac_key_is_random_outside_prod_and_never_empty() -> None:
    first, second = make(), make()
    assert first.rate_limit_hmac_key is not None and second.rate_limit_hmac_key is not None
    assert (
        first.rate_limit_hmac_key.get_secret_value()
        != second.rate_limit_hmac_key.get_secret_value()
    )


def test_a_32_character_hmac_key_is_accepted_in_prod() -> None:
    s = make(**PROD, rate_limit_hmac_key="x" * 32)
    assert s.rate_limit_hmac_key is not None
    assert s.rate_limit_hmac_key.get_secret_value() == "x" * 32


@pytest.mark.parametrize(
    "overrides",
    [
        {"cookie_secure": False},
        {"jwt_issuer": "http://localhost:8001"},  # the default left in place
        {"jwt_issuer": "https://localhost:8001"},
        {"jwt_issuer": "https://127.0.0.1"},
        {"jwt_issuer": "http://identity.shazlo.example"},  # not https
        {"jwt_issuer": "identity.shazlo.example"},
        # Below the OWASP Argon2id baseline: new hashes would be weak.
        {"argon2_memory_cost_kib": 19_455},
        {"argon2_memory_cost_kib": 1_945},  # a dropped digit
        {"argon2_time_cost": 1},
    ],
)
def test_unsafe_prod_settings_are_rejected(overrides: dict[str, object]) -> None:
    values = {**PROD, "rate_limit_hmac_key": "x" * 32, **overrides}
    with pytest.raises(ValidationError):
        make(**values)


def test_the_same_unsafe_settings_are_fine_outside_prod() -> None:
    s = make(cookie_secure=False, jwt_issuer="http://localhost:8001")
    assert s.cookie_secure is False
    # The tests hash with tiny costs to stay fast.
    cheap = make(env="test", argon2_memory_cost_kib=8, argon2_time_cost=1)
    assert (cheap.argon2_memory_cost_kib, cheap.argon2_time_cost) == (8, 1)


def test_the_argon2_baseline_and_more_are_accepted_in_prod() -> None:
    base = {**PROD, "rate_limit_hmac_key": "x" * 32}
    assert make(**base).argon2_memory_cost_kib == 19_456
    stronger = make(**base, argon2_memory_cost_kib=65_536, argon2_time_cost=3, argon2_parallelism=4)
    assert (stronger.argon2_time_cost, stronger.argon2_parallelism) == (3, 4)


@pytest.mark.parametrize(
    ("memory_kib", "time_cost"),
    [
        # OWASP's equally strong Argon2id settings: less memory, more passes.
        (47_104, 1),
        (19_456, 2),
        (12_288, 3),
        (9_216, 4),
        (7_168, 5),
        # More of either is stronger still.
        (65_536, 1),
        (12_288, 4),
        (7_168, 10),
    ],
)
def test_every_owasp_argon2_setting_is_accepted_in_prod(memory_kib: int, time_cost: int) -> None:
    s = make(
        **PROD,
        rate_limit_hmac_key="x" * 32,
        argon2_memory_cost_kib=memory_kib,
        argon2_time_cost=time_cost,
    )
    assert (s.argon2_memory_cost_kib, s.argon2_time_cost) == (memory_kib, time_cost)


@pytest.mark.parametrize(
    ("memory_kib", "time_cost"),
    [
        # Just under each OWASP pair.
        (47_103, 1),
        (19_455, 2),
        (12_287, 3),
        (9_215, 4),
        (7_167, 5),
        (7_167, 9),  # passes past five do not stand in for memory
        (19_456, 1),
        (8_192, 2),
        (19, 2),
        (1_945, 2),  # a dropped digit
    ],
)
def test_argon2_settings_weaker_than_owasp_are_refused_in_prod(
    memory_kib: int, time_cost: int
) -> None:
    with pytest.raises(ValidationError, match="OWASP"):
        make(
            **PROD,
            rate_limit_hmac_key="x" * 32,
            argon2_memory_cost_kib=memory_kib,
            argon2_time_cost=time_cost,
        )


@pytest.mark.parametrize(
    "overrides",
    [
        {"argon2_time_cost": 0},
        {"argon2_parallelism": 0},
        {"argon2_memory_cost_kib": 7},
        {"argon2_memory_cost_kib": 15, "argon2_parallelism": 2},  # Argon2 needs 8 KiB a lane
    ],
)
def test_argon2_costs_that_cannot_run_are_rejected_in_every_env(
    overrides: dict[str, object],
) -> None:
    with pytest.raises(ValidationError):
        make(env="test", **overrides)


def test_an_empty_hmac_key_outside_prod_counts_as_unset() -> None:
    """`RATE_LIMIT_HMAC_KEY=` copied from .env.example gets a random key, not an empty one."""
    s = make(rate_limit_hmac_key="")
    assert s.rate_limit_hmac_key is not None
    assert len(s.rate_limit_hmac_key.get_secret_value()) == 64


def test_samesite_none_requires_secure() -> None:
    with pytest.raises(ValidationError, match="cookie_secure"):
        make(cookie_samesite="none", cookie_secure=False)
    s = make(cookie_samesite="none", cookie_secure=True)
    assert s.cookie_samesite == "none"
    # Lax or strict without Secure stays possible for local http development.
    assert make(cookie_samesite="lax", cookie_secure=False).cookie_secure is False


@pytest.mark.parametrize("seconds", [0, 60])
def test_reuse_grace_window_bounds_are_inclusive(seconds: int) -> None:
    assert make(refresh_reuse_grace_seconds=seconds).refresh_reuse_grace_seconds == seconds


@pytest.mark.parametrize("ttl", [1, 3600])
def test_access_token_ttl_bounds_are_inclusive(ttl: int) -> None:
    assert make(access_token_ttl_seconds=ttl).access_token_ttl_seconds == ttl


@pytest.mark.parametrize("origin", ["*", "null", "https://one.example/path", "one.example"])
def test_only_exact_origins_may_send_credentials(origin: str) -> None:
    with pytest.raises(ValidationError, match="origin"):
        make(cors_allowed_origins=origin)


@pytest.mark.parametrize("origins", ["http://one.example", "https://localhost:5192", ""])
def test_prod_refuses_to_start_without_public_https_origins(
    key_pems: dict[str, str], origins: str
) -> None:
    keys = {"jwt_keys": json.dumps({"k": key_pems["test-key-1"]}), "rate_limit_hmac_key": "k" * 32}
    # The settings alone load: the seed command and the migrations do not need the origins.
    settings = make(**PROD, **keys, cors_allowed_origins=origins)
    with pytest.raises(RuntimeError, match="CORS_ALLOWED_ORIGINS"):
        create_app(settings, readiness_checks={})
    create_app(
        make(**PROD, **keys, cors_allowed_origins="https://one.example"), readiness_checks={}
    )


def test_prod_with_the_default_origins_does_not_start(key_pems: dict[str, str]) -> None:
    keys = json.dumps({"k": key_pems["test-key-1"]})
    with pytest.raises(RuntimeError, match="CORS_ALLOWED_ORIGINS"):
        create_app(make(**PROD, jwt_keys=keys, rate_limit_hmac_key="k" * 32), readiness_checks={})


@pytest.mark.parametrize("network", ["0.0.0.0/0", "0.0.0.0/1", "::/0"])
def test_prod_refuses_a_proxy_network_that_takes_in_the_clients(network: str) -> None:
    with pytest.raises(ValidationError, match="too wide"):
        make(**PROD, trusted_proxies=f"10.0.0.0/8,{network}")
    make(**PROD, rate_limit_hmac_key="k" * 32, trusted_proxies="10.0.0.0/8")


def test_a_password_minimum_that_is_a_typo_is_refused() -> None:
    for wrong in (0, 129):
        with pytest.raises(ValidationError, match="password_min_length"):
            make(password_min_length=wrong)
    with pytest.raises(ValidationError, match="at least 12"):
        make(**PROD, password_min_length=1)
    prod = make(**PROD, rate_limit_hmac_key="k" * 32, password_min_length=16)
    assert prod.password_min_length == 16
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
        make(**PROD, rate_limit_hmac_key="x" * 32, database_url=url)
    assert password not in str(refused.value)
    verified = "postgresql://u:p@db.example.com/db?sslmode=verify-full&sslrootcert=/run/ca.pem"
    assert (
        make(**PROD, rate_limit_hmac_key="x" * 32, database_url=verified).database_url == verified
    )


def test_the_tls_opt_out_is_explicit_and_only_for_a_private_database(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("DATABASE_ALLOW_PRIVATE_WITHOUT_TLS", "true")
    socket = "postgresql://u:p@/db?host=/var/run/postgresql"
    assert (
        make(
            **PROD, rate_limit_hmac_key="x" * 32, database_url=socket
        ).database_allow_private_without_tls
        is True
    )
    with pytest.raises(ValidationError, match="names another host"):
        make(
            **PROD, rate_limit_hmac_key="x" * 32, database_url="postgresql://u:p@db.example.com/db"
        )
