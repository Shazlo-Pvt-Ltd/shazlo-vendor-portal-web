import pytest

from shazlo_security.postgres_url import DatabaseTlsError, check_database_tls


@pytest.fixture(autouse=True)
def no_libpq_environment(monkeypatch: pytest.MonkeyPatch) -> None:
    for name in ("PGSSLMODE", "PGSSLROOTCERT"):
        monkeypatch.delenv(name, raising=False)


VERIFIED = "postgresql+asyncpg://u:p@db.example.com:5432/db?sslmode=verify-full"


@pytest.mark.parametrize("opted_out", [False, True])
def test_a_verified_connection_is_accepted(opted_out: bool) -> None:
    for url in (VERIFIED, VERIFIED + "&sslrootcert=/run/ca.pem"):
        check_database_tls(url, allow_private_without_tls=opted_out)


@pytest.mark.parametrize(
    "query",
    ["", "?sslmode=disable", "?sslmode=prefer", "?sslmode=require", "?sslmode=verify-ca"]
    + ["?ssl=verify-full", "?sslmode=verify-full&sslmode=disable"],
)
def test_anything_less_is_refused_without_repeating_the_url(query: str) -> None:
    password = "hunter2"  # apart from the URL, which the secret scan would report
    url = f"postgresql://user:{password}@db.example.com/db{query}"
    for opted_out in (False, True):
        with pytest.raises(DatabaseTlsError) as refused:
            check_database_tls(url, allow_private_without_tls=opted_out)
        assert password not in str(refused.value)
        assert "db.example.com" not in str(refused.value)


def test_the_mode_may_come_from_the_environment_but_the_url_wins(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Both drivers read PGSSLMODE when the URL has no sslmode.
    monkeypatch.setenv("PGSSLMODE", "verify-full")
    check_database_tls("postgresql://u:p@db.example.com/db", allow_private_without_tls=False)
    with pytest.raises(DatabaseTlsError):
        check_database_tls(
            "postgresql://u:p@db.example.com/db?sslmode=disable", allow_private_without_tls=False
        )


def test_the_systems_store_must_be_named_as_a_file(monkeypatch: pytest.MonkeyPatch) -> None:
    with pytest.raises(DatabaseTlsError, match="path of a CA file"):
        check_database_tls(VERIFIED + "&sslrootcert=system", allow_private_without_tls=False)
    monkeypatch.setenv("PGSSLROOTCERT", "system")
    with pytest.raises(DatabaseTlsError, match="path of a CA file"):
        check_database_tls(VERIFIED, allow_private_without_tls=False)


PRIVATE = [
    "u:p@/db?host=/var/run/postgresql",
    "u:p@%2Fvar%2Frun%2Fpostgresql/db",
    "u:p@localhost:5432/db",
    "u:p@127.0.0.1/db",
    "u:p@[::1]:5432/db",
    "u:p@10.0.3.4:5432/db",
    "u:p@[fd00::7]/db",
    "u:p@postgres:5432/db",
    "u:p@db.data.internal/db",
    "u:p@10.0.3.4:5432,10.0.3.5:5432/db",
]


@pytest.mark.parametrize("rest", PRIVATE)
def test_a_private_database_needs_the_opt_out(rest: str) -> None:
    url = "postgresql://" + rest
    check_database_tls(url, allow_private_without_tls=True)
    with pytest.raises(DatabaseTlsError, match="must verify the server"):
        check_database_tls(url, allow_private_without_tls=False)


@pytest.mark.parametrize(
    "rest",
    [
        "u:p@db.example.com/db",
        "u:p@8.8.8.8/db",
        "u:p@[2001:4860:4860::8888]:5432/db",
        "u:p@internal.example.com/db",
        "u:p@localhost.example.com/db",
        # Every host counts, wherever the URL names it.
        "u:p@10.0.3.4,db.example.com:5432/db",
        "u:p@localhost/db?host=db.example.com",
        "u:p@localhost/db?hostaddr=8.8.8.8",
        "u:p@/db",
        "/db",
    ],
)
def test_the_opt_out_is_refused_for_any_other_host(rest: str) -> None:
    with pytest.raises(DatabaseTlsError, match="names another host, or none"):
        check_database_tls("postgresql://" + rest, allow_private_without_tls=True)
