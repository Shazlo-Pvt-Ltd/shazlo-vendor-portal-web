"""Access tokens issued before a password change, a reset or a deactivation stop working (#377).

Refresh families already end on those changes; these tests are about the access tokens that are
still inside their 15 minutes. Each admin has a session version in the database, every identity-api
token carries the version it was issued under, and a token whose version is not the current one
is refused. A counter rather than a time, because `iat` has one-second resolution: an old token
and the token issued by the change can share the same second.
"""

import asyncio
import uuid
from collections.abc import AsyncIterator, Callable, Coroutine
from datetime import UTC, datetime
from types import MappingProxyType
from typing import Any

import httpx
import jwt
import pytest
from fakeredis import FakeAsyncRedis
from redis.exceptions import ConnectionError as RedisConnectionError
from shazlo_auth import AccessClaims
from shazlo_security.passwords import PasswordService
from shazlo_security.tokens import TokenIssuer
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncEngine, AsyncSession

from identity_api.api.deps import token_session_version
from identity_api.app import create_app
from identity_api.core.security import password_config
from identity_api.core.settings import Settings
from identity_api.db.models import Admin, Role
from identity_api.db.session import create_engine, create_sessionmaker, get_session
from identity_api.services.admins import Actor, AdminService

ORIGIN = "https://shell.test"
PASSWORD = "correct horse battery"
NEW_PASSWORD = "another long passphrase"
TEMPORARY_PASSWORD = "temporary pass phrase"
REVIEWER = "reviewer@shazlo.test"
BOSS = "boss@shazlo.test"

MakeAdmin = Callable[..., Any]


@pytest.fixture
def api_settings(settings: Settings, override: Callable[..., Settings]) -> Settings:
    return override(
        settings,
        jwt_issuer="https://identity.test",
        cors_allowed_origins=[ORIGIN],
        argon2_memory_cost_kib=8,
        argon2_time_cost=1,
    )


@pytest.fixture
async def redis() -> AsyncIterator[FakeAsyncRedis]:
    client = FakeAsyncRedis()
    yield client
    await client.flushall()
    await client.aclose()


@pytest.fixture
async def client(
    api_settings: Settings, session: AsyncSession, redis: FakeAsyncRedis
) -> AsyncIterator[httpx.AsyncClient]:
    app = create_app(api_settings, readiness_checks={}, redis=redis)

    async def test_session() -> AsyncIterator[AsyncSession]:
        yield session  # rolled back after the test

    app.dependency_overrides[get_session] = test_session
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app),
        base_url="https://identity.test",
        headers={"Origin": ORIGIN},
    ) as http:
        http.app = app  # type: ignore[attr-defined]
        yield http


@pytest.fixture
def make_admin(api_settings: Settings, session: AsyncSession) -> MakeAdmin:
    passwords = PasswordService(password_config(api_settings))

    async def make(email: str = REVIEWER, *, role: str = "vendor_reviewer") -> Admin:
        admin = Admin(
            email=email,
            password_hash=await passwords.hash(PASSWORD),
            display_name="Test Admin",
            must_change_password=False,
            roles=[await session.get_one(Role, role)],
        )
        session.add(admin)
        await session.commit()
        return admin

    return make


def issuer_of(client: httpx.AsyncClient) -> TokenIssuer:
    issuer: TokenIssuer = client.app.state.token_issuer  # type: ignore[attr-defined]
    return issuer


def auth(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


async def sign_in(client: httpx.AsyncClient, email: str, password: str = PASSWORD) -> str:
    client.cookies.clear()
    response = await client.post("/v1/auth/login", json={"email": email, "password": password})
    assert response.status_code == 200, response.text
    token: str = response.json()["access_token"]
    return token


async def change_password(
    client: httpx.AsyncClient, token: str, current: str, new: str
) -> httpx.Response:
    client.cookies.clear()
    return await client.post(
        "/v1/auth/change-password",
        headers=auth(token),
        json={"current_password": current, "new_password": new},
    )


async def assert_refused(client: httpx.AsyncClient, token: str) -> None:
    """The token gets 401 on every kind of identity-api endpoint that takes a bearer token."""
    me = await client.get("/v1/me", headers=auth(token))
    assert me.status_code == 401, me.text
    assert me.json()["error"]["code"] == "unauthorized"
    exchanged = await client.post(
        "/v1/auth/token", headers=auth(token), json={"audience": "vendor-api"}
    )
    assert exchanged.status_code == 401, exchanged.text
    assert exchanged.json()["error"]["code"] == "unauthorized"
    names = await client.get(
        "/v1/admins/names", headers=auth(token), params={"ids": [str(uuid.uuid4())]}
    )
    assert names.status_code == 401
    changed = await change_password(client, token, PASSWORD, "yet another pass phrase")
    assert changed.status_code == 401


async def assert_accepted(client: httpx.AsyncClient, token: str) -> None:
    assert (await client.get("/v1/me", headers=auth(token))).status_code == 200
    exchanged = await client.post(
        "/v1/auth/token", headers=auth(token), json={"audience": "vendor-api"}
    )
    assert exchanged.status_code == 200, exchanged.text


# --- change-password -----------------------------------------------------------------------


async def test_change_password_ends_every_older_access_token(
    client: httpx.AsyncClient, make_admin: MakeAdmin
) -> None:
    await make_admin()
    other_device = await sign_in(client, REVIEWER)
    here = await sign_in(client, REVIEWER)
    for token in (other_device, here):
        await assert_accepted(client, token)

    changed = await change_password(client, here, PASSWORD, NEW_PASSWORD)
    assert changed.status_code == 200, changed.text

    # The token that asked for the change and the one on the other device both stop at once.
    await assert_refused(client, here)
    await assert_refused(client, other_device)
    # The token the change returned works, and so does a fresh login with the new password.
    await assert_accepted(client, changed.json()["access_token"])
    await assert_accepted(client, await sign_in(client, REVIEWER, NEW_PASSWORD))


async def test_tokens_issued_in_the_same_second_as_the_change_are_told_apart(
    client: httpx.AsyncClient, make_admin: MakeAdmin, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Every token below carries the same `iat`: the old one must still be refused and the new
    # ones accepted, so the check cannot rest on the issue time.
    frozen = datetime.now(UTC).replace(microsecond=0)
    monkeypatch.setattr(issuer_of(client), "_clock", lambda: frozen)
    await make_admin()
    old = await sign_in(client, REVIEWER)

    changed = await change_password(client, old, PASSWORD, NEW_PASSWORD)
    assert changed.status_code == 200
    new = changed.json()["access_token"]
    fresh = await sign_in(client, REVIEWER, NEW_PASSWORD)
    issued = {jwt.decode(t, options={"verify_signature": False})["iat"] for t in (old, new, fresh)}
    assert issued == {int(frozen.timestamp())}

    await assert_refused(client, old)
    await assert_accepted(client, new)
    await assert_accepted(client, fresh)


async def test_a_failed_password_change_keeps_the_token(
    client: httpx.AsyncClient, make_admin: MakeAdmin
) -> None:
    await make_admin()
    token = await sign_in(client, REVIEWER)
    wrong = await change_password(client, token, "not the password", NEW_PASSWORD)
    assert wrong.status_code == 400
    weak = await change_password(client, token, PASSWORD, "short")
    assert weak.status_code == 422
    await assert_accepted(client, token)


async def test_a_change_by_one_admin_leaves_other_admins_tokens(
    client: httpx.AsyncClient, make_admin: MakeAdmin
) -> None:
    await make_admin()
    await make_admin("other@shazlo.test")
    other = await sign_in(client, "other@shazlo.test")
    mine = await sign_in(client, REVIEWER)
    assert (await change_password(client, mine, PASSWORD, NEW_PASSWORD)).status_code == 200
    await assert_accepted(client, other)


async def test_refresh_after_the_change_issues_a_working_token(
    client: httpx.AsyncClient, make_admin: MakeAdmin
) -> None:
    await make_admin()
    changed = await change_password(client, await sign_in(client, REVIEWER), PASSWORD, NEW_PASSWORD)
    assert changed.status_code == 200
    # The session the change started refreshes into a token of the new version.
    refreshed = await client.post("/v1/auth/refresh")
    assert refreshed.status_code == 200, refreshed.text
    await assert_accepted(client, refreshed.json()["access_token"])


# --- reset and deactivation by a super admin -------------------------------------------------


async def test_a_reset_ends_older_access_tokens(
    client: httpx.AsyncClient, make_admin: MakeAdmin
) -> None:
    await make_admin(BOSS, role="super_admin")
    admin = await make_admin()
    boss = await sign_in(client, BOSS)
    old = await sign_in(client, REVIEWER)

    reset = await client.post(
        f"/v1/admins/{admin.id}/reset-password",
        headers=auth(boss),
        json={"new_password": TEMPORARY_PASSWORD},
    )
    assert reset.status_code == 204

    # Not just `403 password_change_required`: the old token is no longer a session at all, so it
    # cannot even set a new password with the temporary one.
    me = await client.get("/v1/me", headers=auth(old))
    assert me.status_code == 401
    stolen = await change_password(client, old, TEMPORARY_PASSWORD, NEW_PASSWORD)
    assert stolen.status_code == 401

    # The admin signs in with the temporary password and changes it as usual.
    pending = await sign_in(client, REVIEWER, TEMPORARY_PASSWORD)
    changed = await change_password(client, pending, TEMPORARY_PASSWORD, NEW_PASSWORD)
    assert changed.status_code == 200, changed.text
    await assert_accepted(client, changed.json()["access_token"])
    # The boss's own token is untouched.
    await assert_accepted(client, boss)


async def test_deactivating_and_reactivating_does_not_revive_older_tokens(
    client: httpx.AsyncClient, make_admin: MakeAdmin
) -> None:
    await make_admin(BOSS, role="super_admin")
    admin = await make_admin()
    boss = await sign_in(client, BOSS)
    old = await sign_in(client, REVIEWER)

    for active in (False, True):
        response = await client.patch(
            f"/v1/admins/{admin.id}", headers=auth(boss), json={"is_active": active}
        )
        assert response.status_code == 200

    await assert_refused(client, old)
    await assert_accepted(client, await sign_in(client, REVIEWER))


async def test_renaming_or_changing_roles_keeps_access_tokens(
    client: httpx.AsyncClient, make_admin: MakeAdmin
) -> None:
    await make_admin(BOSS, role="super_admin")
    admin = await make_admin()
    boss = await sign_in(client, BOSS)
    token = await sign_in(client, REVIEWER)
    response = await client.patch(
        f"/v1/admins/{admin.id}",
        headers=auth(boss),
        json={"display_name": "Renamed", "roles": ["super_admin", "vendor_reviewer"]},
    )
    assert response.status_code == 200
    await assert_accepted(client, token)


# --- Redis fails while a deactivation ends the refresh families ------------------------------
#
# The deactivation itself is committed (it must take effect with Redis down), so the families
# are left behind. They must not become usable again when the admin is reactivated.


def break_revoke_all(client: httpx.AsyncClient, monkeypatch: pytest.MonkeyPatch) -> None:
    async def redis_down(_subject_id: uuid.UUID) -> int:
        raise RedisConnectionError("Redis is down")

    # One store, shared by the sessions and the admin service.
    store = client.app.state.admins._refresh_tokens  # type: ignore[attr-defined]
    monkeypatch.setattr(store, "revoke_all", redis_down)


async def set_active(
    client: httpx.AsyncClient, boss: str, admin_id: uuid.UUID, active: bool
) -> httpx.Response:
    return await client.patch(
        f"/v1/admins/{admin_id}", headers=auth(boss), json={"is_active": active}
    )


async def test_reactivation_does_not_revive_sessions_a_deactivation_failed_to_end(
    client: httpx.AsyncClient, make_admin: MakeAdmin, monkeypatch: pytest.MonkeyPatch
) -> None:
    await make_admin(BOSS, role="super_admin")
    admin = await make_admin()
    boss = await sign_in(client, BOSS)
    await sign_in(client, REVIEWER)
    stolen_cookie = client.cookies["__Host-identity_refresh"]

    break_revoke_all(client, monkeypatch)
    with pytest.raises(RedisConnectionError):
        await set_active(client, boss, admin.id, False)
    monkeypatch.undo()
    assert (await set_active(client, boss, admin.id, True)).status_code == 200

    client.cookies.clear()
    client.cookies.set("__Host-identity_refresh", stolen_cookie)
    refreshed = await client.post("/v1/auth/refresh")
    assert refreshed.status_code == 401, refreshed.text
    assert refreshed.json()["error"]["code"] == "invalid_refresh_token"


async def test_repeating_a_deactivation_ends_the_sessions_it_failed_to_end(
    client: httpx.AsyncClient,
    make_admin: MakeAdmin,
    redis: FakeAsyncRedis,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    await make_admin(BOSS, role="super_admin")
    admin = await make_admin()
    boss = await sign_in(client, BOSS)
    await sign_in(client, REVIEWER)

    break_revoke_all(client, monkeypatch)
    with pytest.raises(RedisConnectionError):
        await set_active(client, boss, admin.id, False)
    monkeypatch.undo()
    assert await redis.smembers(f"identity:ra:{admin.id}")

    assert (await set_active(client, boss, admin.id, False)).status_code == 200
    assert not await redis.smembers(f"identity:ra:{admin.id}")


async def test_a_reactivation_that_cannot_end_the_old_sessions_changes_nothing(
    client: httpx.AsyncClient,
    make_admin: MakeAdmin,
    session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    await make_admin(BOSS, role="super_admin")
    admin = await make_admin()
    boss = await sign_in(client, BOSS)
    assert (await set_active(client, boss, admin.id, False)).status_code == 200

    break_revoke_all(client, monkeypatch)
    with pytest.raises(RedisConnectionError):
        await set_active(client, boss, admin.id, True)
    # What closing the request's own session does (the test's session outlives the request).
    await session.rollback()
    await session.refresh(admin)
    assert admin.is_active is False


# --- Redis fails after a reset committed (#383) ----------------------------------------------
#
# The reset is committed before the families are ended, so with Redis failing there they are all
# left in Redis. The `session_version` each family carries is what ends them.


async def refresh_with(client: httpx.AsyncClient, cookie: str) -> httpx.Response:
    client.cookies.clear()
    client.cookies.set("__Host-identity_refresh", cookie)
    return await client.post("/v1/auth/refresh")


def assert_session_over(response: httpx.Response) -> None:
    assert response.status_code == 401, response.text
    assert response.json()["error"]["code"] == "invalid_refresh_token"


async def reset(client: httpx.AsyncClient, boss: str, admin_id: uuid.UUID) -> httpx.Response:
    return await client.post(
        f"/v1/admins/{admin_id}/reset-password",
        headers=auth(boss),
        json={"new_password": TEMPORARY_PASSWORD},
    )


@pytest.mark.parametrize("resets", [1, 2], ids=["one reset", "two resets"])
async def test_a_reset_ends_the_sessions_even_when_redis_fails_after_it(
    client: httpx.AsyncClient,
    make_admin: MakeAdmin,
    redis: FakeAsyncRedis,
    monkeypatch: pytest.MonkeyPatch,
    resets: int,
) -> None:
    await make_admin(BOSS, role="super_admin")
    admin = await make_admin()
    await make_admin("other@shazlo.test")
    boss = await sign_in(client, BOSS)
    cookies = []
    for email in (REVIEWER, REVIEWER, "other@shazlo.test"):
        await sign_in(client, email)
        cookies.append(client.cookies["__Host-identity_refresh"])
    *stolen, others = cookies

    break_revoke_all(client, monkeypatch)
    for _ in range(resets):
        with pytest.raises(RedisConnectionError):
            await reset(client, boss, admin.id)
    monkeypatch.undo()
    assert await redis.smembers(f"identity:ra:{admin.id}")  # nothing was ended in Redis

    for cookie in stolen:
        assert_session_over(await refresh_with(client, cookie))
    # The families are gone once they have been refused.
    assert not await redis.smembers(f"identity:ra:{admin.id}")
    # Another admin's session is untouched, and the reset admin can sign in and stay signed in.
    assert (await refresh_with(client, others)).status_code == 200
    await sign_in(client, REVIEWER, TEMPORARY_PASSWORD)
    assert (await client.post("/v1/auth/refresh")).status_code == 200


async def test_a_change_password_that_cannot_start_the_new_session_ends_the_old_ones(
    client: httpx.AsyncClient, make_admin: MakeAdmin, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Redis fails after the change committed, while the new session is being written."""
    await make_admin()
    await sign_in(client, REVIEWER)
    stolen = client.cookies["__Host-identity_refresh"]
    token = await sign_in(client, REVIEWER)

    async def redis_down(*_args: object, **_kwargs: object) -> None:
        raise RedisConnectionError("Redis is down")

    store = client.app.state.auth._refresh_tokens  # type: ignore[attr-defined]
    monkeypatch.setattr(store, "start_family", redis_down)
    with pytest.raises(RedisConnectionError):
        await change_password(client, token, PASSWORD, NEW_PASSWORD)
    monkeypatch.undo()

    assert_session_over(await refresh_with(client, stolen))
    await sign_in(client, REVIEWER, NEW_PASSWORD)


async def test_a_session_from_before_families_kept_the_version_lasts_until_the_first_change(
    client: httpx.AsyncClient,
    make_admin: MakeAdmin,
    redis: FakeAsyncRedis,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A family started before this release has no `subject_version`: it counts as version 0,
    so a deployment does not sign everyone out, but the first change ends it like any other."""
    await make_admin(BOSS, role="super_admin")
    admin = await make_admin()
    boss = await sign_in(client, BOSS)
    await sign_in(client, REVIEWER)
    for key in await redis.keys("identity:rf:*"):
        await redis.hdel(key, "subject_version")
    refreshed = await client.post("/v1/auth/refresh")
    assert refreshed.status_code == 200, refreshed.text
    old = client.cookies["__Host-identity_refresh"]

    break_revoke_all(client, monkeypatch)
    with pytest.raises(RedisConnectionError):
        await reset(client, boss, admin.id)
    monkeypatch.undo()
    assert_session_over(await refresh_with(client, old))


# --- the claim itself ------------------------------------------------------------------------


async def test_tokens_carry_the_session_version(
    client: httpx.AsyncClient, make_admin: MakeAdmin
) -> None:
    await make_admin()
    first = await sign_in(client, REVIEWER)
    changed = await change_password(client, first, PASSWORD, NEW_PASSWORD)
    versions = [
        jwt.decode(token, options={"verify_signature": False})["session_version"]
        for token in (first, changed.json()["access_token"])
    ]
    assert versions == [0, 1]
    # A token for another service does not carry it: only identity-api reads it.
    exchanged = await client.post(
        "/v1/auth/token",
        headers=auth(changed.json()["access_token"]),
        json={"audience": "vendor-api"},
    )
    claims = jwt.decode(exchanged.json()["access_token"], options={"verify_signature": False})
    assert "session_version" not in claims


async def test_a_token_from_before_the_version_existed_works_until_the_first_change(
    client: httpx.AsyncClient, make_admin: MakeAdmin
) -> None:
    # Tokens issued before this release have no `session_version`: they count as version 0, so a
    # deployment does not sign everyone out, but the first change ends them like any other.
    admin = await make_admin()
    legacy = (
        issuer_of(client)
        .issue(subject=admin.id, roles=["vendor_reviewer"], audience="identity-api")
        .token
    )
    await assert_accepted(client, legacy)

    current = await sign_in(client, REVIEWER)
    assert (await change_password(client, current, PASSWORD, NEW_PASSWORD)).status_code == 200
    await assert_refused(client, legacy)


@pytest.mark.parametrize("value", ["0", True, False, None, 0.0, -1, [0]])
async def test_a_malformed_session_version_is_refused(
    client: httpx.AsyncClient, make_admin: MakeAdmin, value: object
) -> None:
    admin = await make_admin()
    token = (
        issuer_of(client)
        .issue(
            subject=admin.id,
            roles=["vendor_reviewer"],
            audience="identity-api",
            extra_claims={"session_version": value},
        )
        .token
    )
    response = await client.get("/v1/me", headers=auth(token))
    assert response.status_code == 401


def claims_with(**extra: object) -> AccessClaims:
    return AccessClaims(
        subject=uuid.uuid4(), roles=(), jti="j", extra=MappingProxyType(dict(extra))
    )


def test_token_session_version_reads_only_plain_integers() -> None:
    assert token_session_version(claims_with()) == 0
    assert token_session_version(claims_with(session_version=0)) == 0
    assert token_session_version(claims_with(session_version=7)) == 7
    for bad in ("0", True, False, None, 0.0, 1.5, [0], {"v": 0}):
        assert token_session_version(claims_with(session_version=bad)) is None


# --- concurrent changes (real Postgres, one connection each, as two requests would have) ------

Bump = Callable[[AdminService, AsyncSession, Admin, Actor], Coroutine[Any, Any, object]]


async def _reset(admins: AdminService, db: AsyncSession, admin: Admin, boss: Actor) -> object:
    return await admins.reset_password(db, admin.id, TEMPORARY_PASSWORD, actor=boss)


async def _deactivate(admins: AdminService, db: AsyncSession, admin: Admin, boss: Actor) -> object:
    return await admins.update_admin(db, admin.id, actor=boss, is_active=False)


@pytest.mark.parametrize("bump", [_reset, _deactivate], ids=["reset", "deactivate"])
async def test_a_change_waiting_for_another_moves_the_version_on_from_the_latest_value(
    api_settings: Settings, migrated_db: str, redis: FakeAsyncRedis, bump: Bump
) -> None:
    """Another change has moved the version from 0 to 1 and not committed yet. A reset or a
    deactivation that loaded the row before must wait for it and end at 2: if both wrote 1, a
    token issued by the first change would survive the second."""
    app = create_app(api_settings, readiness_checks={}, redis=redis)
    engine = create_engine(migrated_db)
    sessions = create_sessionmaker(engine)
    email = f"race-{uuid.uuid4().hex[:12]}@shazlo.test"
    try:
        async with sessions() as setup:
            admin = Admin(
                email=email,
                password_hash=await PasswordService(password_config(api_settings)).hash(PASSWORD),
                display_name="Race",
                must_change_password=False,
                roles=[await setup.get_one(Role, "vendor_reviewer")],
            )
            boss = Admin(
                email=f"boss-{email}",
                password_hash="unused",
                display_name="Boss",
                must_change_password=False,
                roles=[await setup.get_one(Role, "super_admin")],
            )
            setup.add_all([admin, boss])
            await setup.commit()
            actor = Actor(boss.id, 0)
        async with sessions() as first, sessions() as second:
            stale = await second.get_one(Admin, admin.id)  # loaded while the version is 0
            locked = await first.get_one(Admin, admin.id, with_for_update=True)
            locked.session_version += 1
            await first.flush()  # updated and locked, not committed
            task = asyncio.create_task(bump(app.state.admins, second, stale, actor))
            await wait_for_a_lock_wait(engine, task)
            await first.commit()
            await asyncio.wait_for(task, 10)
        async with sessions() as check:
            assert (await check.get_one(Admin, admin.id)).session_version == 2
    finally:
        async with engine.begin() as connection:
            await connection.execute(
                text("DELETE FROM admins WHERE email LIKE :e"), {"e": f"%{email}"}
            )
        await engine.dispose()


async def wait_for_a_lock_wait(engine: AsyncEngine, task: asyncio.Task[Any]) -> None:
    """Returns once some connection waits for a row lock (the second change, behind the first)."""
    async with engine.connect() as watcher:
        for _ in range(200):
            assert not task.done(), "the change finished without waiting for the row lock"
            waiting = await watcher.scalar(
                text(
                    "SELECT count(*) FROM pg_stat_activity "
                    "WHERE datname = current_database() AND wait_event_type = 'Lock'"
                )
            )
            if waiting:
                return
            await asyncio.sleep(0.05)
    raise AssertionError("nothing waited for the row lock")
