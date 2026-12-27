"""Deployment mistakes that used to pass unnoticed (#338, ADR 0011).

- the seller app and the admin app running with a different `REDIS_URL` or `OUTBOX_EVENTS_ENABLED`;
- an app or the worker on another one's database login (it passes the power check, then fails);
- `db-logins` before `alembic upgrade head`;
- a login password that breaks a `DATABASE_URL`.

The pure rules are tested without a database; the rest needs Postgres like the other database tests.
"""

import asyncio
import secrets
import uuid
from collections.abc import AsyncIterator
from types import SimpleNamespace

import asyncpg
import pytest
from alembic import command
from alembic.config import Config
from pydantic import SecretStr
from sqlalchemy.engine import make_url
from sqlalchemy.ext.asyncio import AsyncSession

from vendor_api import cli, worker
from vendor_api.api.health import default_readiness_checks
from vendor_api.app_common import record_shared_settings
from vendor_api.core.settings import Settings
from vendor_api.db.roles import group_problems, password_problems
from vendor_api.db.session import create_engine, create_sessionmaker, libpq_url
from vendor_api.services.deployment_marker import (
    Marker,
    marker_for,
    marker_problems,
    mismatches,
    record_marker,
    redis_fingerprint,
)

# --- the shared-settings marker --------------------------------------------------------------


def test_the_redis_fingerprint_ignores_credentials_but_not_the_instance() -> None:
    same = redis_fingerprint("redis://:secret@cache.internal:6379/0")
    assert same == redis_fingerprint("rediss://other-password@CACHE.internal/0")
    assert same != redis_fingerprint("redis://cache.internal:6379/1")
    assert same != redis_fingerprint("redis://cache-2.internal:6379/0")
    assert "secret" not in same


def test_the_redis_fingerprint_reads_the_database_from_the_query_too() -> None:
    # redis-py takes `?db=` over the path, so these name the same database or different ones.
    assert redis_fingerprint("redis://cache:6379?db=1") == redis_fingerprint("redis://cache:6379/1")
    assert redis_fingerprint("redis://cache:6379?db=1") != redis_fingerprint("redis://cache:6379/0")
    assert redis_fingerprint("redis://cache:6379/0?db=2") == redis_fingerprint("redis://cache/2")
    assert redis_fingerprint("redis://cache:6379/") == redis_fingerprint("redis://cache")


def test_a_different_redis_or_outbox_setting_is_reported(settings: Settings) -> None:
    base = marker_for(settings)
    assert mismatches(base, base) == []
    assert mismatches(base, Marker("0" * 64, base.outbox_events_enabled)) == [
        "REDIS_URL differs (a suspended vendor's sessions would not end)"
    ]
    assert mismatches(base, Marker(base.redis_fingerprint, not base.outbox_events_enabled)) == [
        "OUTBOX_EVENTS_ENABLED differs"
    ]


async def test_the_admin_app_on_another_redis_is_not_ready(
    session: AsyncSession, settings: Settings
) -> None:
    await record_marker(session, "seller", settings)
    # Nothing to compare with until the other app has started.
    assert await marker_problems(session, "seller", settings) == []
    assert await marker_problems(session, "admin", settings) == []

    other_redis = settings.model_copy(update={"redis_url": "redis://elsewhere:6379/0"})
    problems = await marker_problems(session, "admin", other_redis)
    assert problems and problems[0].startswith("REDIS_URL differs")

    no_outbox = settings.model_copy(
        update={"outbox_events_enabled": not settings.outbox_events_enabled}
    )
    assert await marker_problems(session, "admin", no_outbox) == ["OUTBOX_EVENTS_ENABLED differs"]


async def test_ready_compares_with_the_other_apps_row(migrated_db: str, settings: Settings) -> None:
    # Through the readiness check itself, on its own connection: the row is committed for real.
    prod = settings.model_copy(update={"env": "prod", "database_url": migrated_db})
    marker = marker_for(prod)
    connection = await asyncpg.connect(libpq_url(migrated_db))
    try:
        await connection.execute(
            "INSERT INTO app_deployment_markers (app, redis_fingerprint, outbox_events_enabled)"
            " VALUES ('seller', $1, $2)",
            marker.redis_fingerprint,
            marker.outbox_events_enabled,
        )
        await default_readiness_checks(prod, "admin")["shared_settings"]()
        moved = prod.model_copy(update={"redis_url": "redis://elsewhere:6379/0"})
        with pytest.raises(RuntimeError, match="REDIS_URL differs"):
            await default_readiness_checks(moved, "admin")["shared_settings"]()
        no_outbox = prod.model_copy(
            update={"outbox_events_enabled": not prod.outbox_events_enabled}
        )
        with pytest.raises(RuntimeError, match="OUTBOX_EVENTS_ENABLED differs"):
            await default_readiness_checks(no_outbox, "admin")["shared_settings"]()
        # The seller app compares with the admin app's row, which is not there yet.
        await default_readiness_checks(moved, "seller")["shared_settings"]()
    finally:
        await connection.execute("DELETE FROM app_deployment_markers")
        await connection.close()


async def test_startup_records_the_marker_in_production_only(
    migrated_db: str, settings: Settings
) -> None:
    engine = create_engine(migrated_db)
    connection = await asyncpg.connect(libpq_url(migrated_db))
    try:
        for env, rows in (("test", 0), ("prod", 1)):
            state = SimpleNamespace(
                settings=settings.model_copy(update={"env": env}),
                web_app="seller",
                sessionmaker=create_sessionmaker(engine),
            )
            await record_shared_settings(SimpleNamespace(state=state))  # type: ignore[arg-type]
            found = await connection.fetchval(
                "SELECT count(*) FROM app_deployment_markers WHERE app = 'seller'"
            )
            assert found == rows, env
    finally:
        await connection.execute("DELETE FROM app_deployment_markers")
        await connection.close()
        await engine.dispose()


async def test_startup_runs_on_when_the_marker_cannot_be_written(
    settings: Settings, caplog: pytest.LogCaptureFixture
) -> None:
    def broken() -> object:
        raise OSError("connection refused")

    state = SimpleNamespace(
        settings=settings.model_copy(update={"env": "prod"}), web_app="admin", sessionmaker=broken
    )
    await record_shared_settings(SimpleNamespace(state=state))  # type: ignore[arg-type]
    assert "could not record shared settings" in caplog.text


async def test_the_marker_is_replaced_by_a_restart(
    session: AsyncSession, settings: Settings
) -> None:
    await record_marker(session, "seller", settings)
    moved = settings.model_copy(update={"redis_url": "redis://elsewhere:6379/0"})
    await record_marker(session, "seller", moved)
    assert await marker_problems(session, "admin", moved) == []


# --- the app's own login ---------------------------------------------------------------------


def test_each_app_must_be_in_its_own_group_and_no_other() -> None:
    assert group_problems("admin", {"vendor_admin"}) == []
    assert group_problems("admin", {"vendor_seller"}) == [
        "is not a member of vendor_admin",
        "is a member of vendor_seller, the group of another app",
    ]
    assert group_problems("seller", set()) == ["is not a member of vendor_seller"]
    assert group_problems("seller", {"vendor_seller", "vendor_admin"}) == [
        "is a member of vendor_admin, the group of another app"
    ]


def test_production_readiness_adds_the_group_and_marker_checks_for_a_web_app(
    settings: Settings,
) -> None:
    prod = settings.model_copy(update={"env": "prod"})
    assert set(default_readiness_checks(prod, "admin")) == {
        "postgres",
        "redis",
        "database_role",
        "app_group",
        "shared_settings",
    }
    assert set(default_readiness_checks(settings, "admin")) == {"postgres", "redis"}


async def test_the_admin_app_on_the_seller_login_is_not_ready(
    migrated_db: str, settings: Settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    tag = uuid.uuid4().hex[:8]
    user, password = f"t_seller_{tag}", secrets.token_urlsafe(24)
    monkeypatch.setenv("DATABASE_URL", migrated_db)
    monkeypatch.setenv("VENDOR_SELLER_DB_USER", user)
    monkeypatch.setenv("VENDOR_SELLER_DB_PASSWORD", password)
    assert cli.main(["db-logins", "--app", "seller"]) == 0
    try:
        url = make_url(migrated_db).set(username=user, password=password)
        prod = settings.model_copy(
            update={"env": "prod", "database_url": url.render_as_string(hide_password=False)}
        )
        await default_readiness_checks(prod, "seller")["app_group"]()
        with pytest.raises(PermissionError, match="not a member of vendor_admin"):
            await default_readiness_checks(prod, "admin")["app_group"]()
    finally:
        connection = await asyncpg.connect(libpq_url(migrated_db))
        try:
            await connection.execute(f'DROP ROLE IF EXISTS "{user}"')
        finally:
            await connection.close()


@pytest.mark.parametrize("app", ["seller", "admin"])
async def test_the_worker_on_another_apps_login_refuses_to_start(
    app: str, migrated_db: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Neither login can do too much, so only the group tells it from the worker's own.
    tag = uuid.uuid4().hex[:8]
    user, password = f"t_{app}_{tag}", secrets.token_urlsafe(24)
    monkeypatch.setenv("DATABASE_URL", migrated_db)
    monkeypatch.setenv(f"VENDOR_{app.upper()}_DB_USER", user)
    monkeypatch.setenv(f"VENDOR_{app.upper()}_DB_PASSWORD", password)
    assert cli.main(["db-logins", "--app", app]) == 0
    url = make_url(migrated_db).set(username=user, password=password)
    engine = create_engine(url.render_as_string(hide_password=False))
    try:
        await worker.refuse_a_powerful_login(engine)
        with pytest.raises(RuntimeError, match="is not a member of vendor_worker"):
            await worker.refuse_another_apps_login(engine)
    finally:
        await engine.dispose()
        connection = await asyncpg.connect(libpq_url(migrated_db))
        try:
            await connection.execute(f'DROP ROLE IF EXISTS "{user}"')
        finally:
            await connection.close()


async def test_the_worker_starts_on_its_own_login(
    migrated_db: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    tag = uuid.uuid4().hex[:8]
    user, password = f"t_worker_{tag}", secrets.token_urlsafe(24)
    monkeypatch.setenv("DATABASE_URL", migrated_db)
    monkeypatch.setenv("VENDOR_WORKER_DB_USER", user)
    monkeypatch.setenv("VENDOR_WORKER_DB_PASSWORD", password)
    assert cli.main(["db-logins", "--app", "worker"]) == 0
    url = make_url(migrated_db).set(username=user, password=password)
    engine = create_engine(url.render_as_string(hide_password=False))
    try:
        await worker.refuse_another_apps_login(engine)
    finally:
        await engine.dispose()
        connection = await asyncpg.connect(libpq_url(migrated_db))
        try:
            await connection.execute(f'DROP ROLE IF EXISTS "{user}"')
        finally:
            await connection.close()


async def test_the_worker_login_that_also_joined_another_apps_group_is_refused(
    migrated_db: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    # It has every right the worker needs, and the seller's too.
    tag = uuid.uuid4().hex[:8]
    user, password = f"t_both_{tag}", secrets.token_urlsafe(24)
    monkeypatch.setenv("DATABASE_URL", migrated_db)
    monkeypatch.setenv("VENDOR_WORKER_DB_USER", user)
    monkeypatch.setenv("VENDOR_WORKER_DB_PASSWORD", password)
    assert cli.main(["db-logins", "--app", "worker"]) == 0
    url = make_url(migrated_db).set(username=user, password=password)
    engine = create_engine(url.render_as_string(hide_password=False))
    connection = await asyncpg.connect(libpq_url(migrated_db))
    try:
        await connection.execute(f'GRANT vendor_seller TO "{user}"')
        with pytest.raises(RuntimeError, match="is a member of vendor_seller, the group of"):
            await worker.refuse_another_apps_login(engine)
    finally:
        await engine.dispose()
        try:
            await connection.execute(f'DROP ROLE IF EXISTS "{user}"')
        finally:
            await connection.close()


async def test_the_worker_in_production_checks_its_group_before_sending(
    migrated_db: str, settings: Settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Through `run`: the owner is in no group, and the power check is set aside to reach this one.
    async def passes(engine: object) -> None:
        return None

    monkeypatch.setattr(worker, "refuse_a_powerful_login", passes)
    prod = settings.model_copy(
        update={
            "env": "prod",
            "database_url": migrated_db,
            "central_publishing_enabled": True,
            "central_api_url": "https://central.example.test",
            "central_signing_key_id": "k1",
            "central_signing_secret": SecretStr(secrets.token_urlsafe(48)),
        }
    )
    with pytest.raises(RuntimeError, match="is not a member of vendor_worker"):
        await asyncio.wait_for(worker.run(prod, asyncio.Event()), 30)


async def test_the_owner_is_in_no_app_group(migrated_db: str, settings: Settings) -> None:
    prod = settings.model_copy(update={"env": "prod", "database_url": migrated_db})
    with pytest.raises(PermissionError, match="not a member of vendor_seller"):
        await default_readiness_checks(prod, "seller")["app_group"]()


# --- db-logins -------------------------------------------------------------------------------


@pytest.fixture
async def unmigrated_db(alembic_config: Config) -> AsyncIterator[str]:
    command.downgrade(alembic_config, "base")
    try:
        yield alembic_config.get_main_option("sqlalchemy.url").replace("%%", "%")  # type: ignore[union-attr]
    finally:
        # The schema is shared by the whole session: leave it at head for later tests.
        command.upgrade(alembic_config, "head")


def test_db_logins_before_migrating_says_so(
    unmigrated_db: str, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setenv("DATABASE_URL", unmigrated_db)
    for app in ("SELLER", "ADMIN", "WORKER", "RECEIVER"):
        monkeypatch.setenv(f"VENDOR_{app}_DB_PASSWORD", secrets.token_urlsafe(24))
    assert cli.main(["db-logins"]) == 1
    err = capsys.readouterr().err
    assert "not migrated at all" in err
    assert "alembic upgrade head" in err


@pytest.mark.parametrize(
    ("password", "fragment"),
    [
        ("short", "at least 16 characters"),
        ("has/a:slash-and-at@sign-1234", "may only hold letters, digits"),
        ("has a space in it 1234567", "may only hold letters, digits"),
    ],
)
def test_a_password_that_is_short_or_breaks_a_url_is_refused(password: str, fragment: str) -> None:
    (problem,) = password_problems("VENDOR_SELLER_DB_PASSWORD", password)
    assert fragment in problem


def test_a_url_safe_password_is_accepted() -> None:
    assert password_problems("X", secrets.token_urlsafe(24)) == []
    assert password_problems("X", "abcDEF0123456789-._~") == []
