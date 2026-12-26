"""The database login of production: no rights on the server (`/ready`), and only the rights in
app_login.sql, which are enough for the API."""

import secrets
import uuid
from collections.abc import AsyncIterator, Callable
from pathlib import Path

import asyncpg
import httpx
import pytest
from fakeredis import FakeAsyncRedis
from shazlo_security.passwords import PasswordService
from sqlalchemy import text
from sqlalchemy.engine import make_url
from sqlalchemy.exc import ProgrammingError
from sqlalchemy.ext.asyncio import AsyncSession

from identity_api.api.health import default_readiness_checks
from identity_api.app import create_app
from identity_api.cli import seed_admin
from identity_api.core.security import password_config
from identity_api.core.settings import Settings
from identity_api.db.session import get_session, libpq_url

APP_LOGIN_SQL = Path(__file__).resolve().parents[1] / "app_login.sql"
EMAIL = "first.admin@shazlo.test"
SEED_PASSWORD = "a temporary seed password"
PASSWORD = "my own long passphrase"
TEMPORARY_PASSWORD = "a temporary passphrase"


def app_login_sql(role: str) -> list[str]:
    """The statements of app_login.sql, for a throwaway role (roles belong to the server)."""
    lines = [
        line for line in APP_LOGIN_SQL.read_text("utf-8").splitlines() if not line.startswith("--")
    ]
    statements = " ".join(lines).replace("identity_app", role).split(";")
    return [statement.strip() for statement in statements if statement.strip()]


# --- /ready -----------------------------------------------------------------------------------


def test_production_readiness_checks_the_login_and_dev_does_not(settings: Settings) -> None:
    dev = default_readiness_checks(settings.model_copy(update={"env": "dev"}))
    # model_copy skips validation, which is fine here: the checks read only env and the URLs.
    prod = default_readiness_checks(settings.model_copy(update={"env": "prod"}))
    assert set(dev) == {"postgres", "redis"}
    assert set(prod) == {"postgres", "redis", "database_role"}


async def test_production_readiness_refuses_a_login_with_rights_on_the_server(
    migrated_db: str, settings: Settings
) -> None:
    async def check(database_url: str) -> None:
        prod = settings.model_copy(update={"env": "prod", "database_url": database_url})
        await default_readiness_checks(prod)["database_role"]()

    async def refused() -> None:
        with pytest.raises(PermissionError, match="rights on the server"):
            await check(login.render_as_string(hide_password=False))

    owner = await asyncpg.connect(libpq_url(migrated_db))
    role = f"t_identity_{uuid.uuid4().hex[:8]}"
    password = secrets.token_hex(24)
    login = make_url(libpq_url(migrated_db)).set(username=role, password=password)
    try:
        await owner.execute(f"CREATE ROLE {role} LOGIN PASSWORD '{password}'")
        await owner.execute(f"CREATE ROLE {role}_group")
        await owner.execute(f"GRANT {role}_group TO {role}")
        await check(login.render_as_string(hide_password=False))

        # What a provider's admin login has without being a superuser: its own, or a group's.
        for power in ("CREATEROLE", "CREATEDB", "BYPASSRLS", "REPLICATION"):
            for holder in (role, f"{role}_group"):
                await owner.execute(f"ALTER ROLE {holder} {power}")
                await refused()
                await owner.execute(f"ALTER ROLE {holder} NO{power}")
        superuser = await owner.fetchval("SELECT current_user")
        for group in (
            "pg_execute_server_program",
            "pg_read_server_files",
            "pg_write_server_files",
            superuser,
        ):
            await owner.execute(f'GRANT "{group}" TO {role}')
            await refused()
            await owner.execute(f'REVOKE "{group}" FROM {role}')
        await check(login.render_as_string(hide_password=False))

        # A superuser that starts as a plain role can go back to being one.
        await owner.execute(f"ALTER ROLE {role} SUPERUSER")
        await refused()
        await owner.execute(f"ALTER ROLE {role} SET role = {role}_group")
        await refused()
    finally:
        await owner.execute(f"DROP ROLE IF EXISTS {role}")
        await owner.execute(f"DROP ROLE IF EXISTS {role}_group")
        await owner.close()


# --- app_login.sql ----------------------------------------------------------------------------


@pytest.fixture
async def client(
    settings: Settings, override: Callable[..., Settings], session: AsyncSession
) -> AsyncIterator[httpx.AsyncClient]:
    """The API with the rights of the production login. The role, its grants and the rows are
    rolled back with the test's transaction."""
    fast = override(settings, argon2_memory_cost_kib=8, argon2_time_cost=1)
    redis = FakeAsyncRedis()
    app = create_app(fast, readiness_checks={}, redis=redis)
    await seed_admin(  # as the owner, as in production
        session,
        PasswordService(password_config(fast)),
        email=EMAIL,
        password=SEED_PASSWORD,
        min_password_length=12,
    )
    role = f"t_identity_{uuid.uuid4().hex[:8]}"
    await session.execute(text(f"CREATE ROLE {role}"))
    for statement in app_login_sql(role):
        await session.execute(text(statement))
    await session.execute(text(f"SET ROLE {role}"))
    await session.commit()

    async def test_session() -> AsyncIterator[AsyncSession]:
        yield session

    app.dependency_overrides[get_session] = test_session
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app),
        base_url="https://identity.test",
        headers={"Origin": "http://localhost:5192"},
    ) as http:
        yield http
    await redis.flushall()
    await redis.aclose()


async def test_the_api_works_with_only_the_rights_in_app_login_sql(
    client: httpx.AsyncClient,
) -> None:
    async def call(method: str, path: str, token: str = "", **body: object) -> httpx.Response:
        headers = {"Authorization": f"Bearer {token}"} if token else {}
        response = await client.request(
            method, path, headers=headers, json=body if method != "GET" else None
        )
        assert response.is_success, f"{method} {path}: {response.text}"
        return response

    login = await call("POST", "/v1/auth/login", email=EMAIL, password=SEED_PASSWORD)
    changed = await call(
        "POST",
        "/v1/auth/change-password",
        login.json()["access_token"],
        current_password=SEED_PASSWORD,
        new_password=PASSWORD,
    )
    token = (await call("POST", "/v1/auth/refresh")).json()["access_token"]
    assert changed.json()["must_change_password"] is False
    created = await call(
        "POST",
        "/v1/admins",
        token,
        email="second@shazlo.test",
        display_name="Second",
        password=TEMPORARY_PASSWORD,
        roles=["vendor_reviewer"],
    )
    admin = f"/v1/admins/{created.json()['id']}"
    await call("PATCH", admin, token, roles=["super_admin"], display_name="Renamed")
    await call("PATCH", admin, token, is_active=False)
    await call("PATCH", admin, token, is_active=True)
    await call("POST", f"{admin}/reset-password", token, new_password=TEMPORARY_PASSWORD)
    await call("POST", "/v1/auth/token", token, audience="vendor-api")
    for path in ("/v1/me", "/v1/roles", "/v1/admins", admin):
        await call("GET", path, token)
    await call("POST", "/v1/auth/logout")


@pytest.mark.parametrize(
    "statement",
    [
        "DROP TABLE admins",
        "TRUNCATE admin_roles",
        "ALTER TABLE admins DROP CONSTRAINT ck_admins_email_lower",
        "CREATE TABLE extra (id int)",
        "DELETE FROM admins",
        "INSERT INTO roles (name) VALUES ('extra')",
    ],
)
async def test_the_login_cannot_do_more_than_that(
    client: httpx.AsyncClient, session: AsyncSession, statement: str
) -> None:
    with pytest.raises(ProgrammingError, match="permission denied|must be owner"):
        await session.execute(text(statement))
