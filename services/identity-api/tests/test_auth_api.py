import asyncio
import gc
import json
import logging
import uuid
from collections.abc import AsyncIterator, Callable
from http.cookies import Morsel, SimpleCookie
from typing import Annotated, Any

import httpx
import jwt
import pytest
from fakeredis import FakeAsyncRedis
from fastapi import Depends
from shazlo_security.passwords import PasswordService
from shazlo_security.refresh_tokens import hash_token
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncEngine, AsyncSession

from identity_api.api.deps import current_admin
from identity_api.app import create_app
from identity_api.core.errors import ApiError
from identity_api.core.security import password_config
from identity_api.core.settings import Settings
from identity_api.db.models import Admin, Role
from identity_api.db.session import create_engine, create_sessionmaker, get_session

ORIGIN = "https://shell.test"
PASSWORD = "correct horse battery"
NEW_PASSWORD = "another long passphrase"

MakeAdmin = Callable[..., Any]


@pytest.fixture
def api_settings(settings: Settings, override: Callable[..., Settings]) -> Settings:
    return override(
        settings,
        jwt_issuer="https://identity.test",
        cors_allowed_origins=[ORIGIN],
        # Small costs keep the password tests fast.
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
        yield session  # rolled back after the test, so tests share no rows

    app.dependency_overrides[get_session] = test_session

    @app.get("/v1/protected")
    async def protected(admin: Annotated[Admin, Depends(current_admin)]) -> dict[str, str]:
        return {"email": admin.email}

    transport = httpx.ASGITransport(app=app)
    # https, so the client treats the Secure refresh cookie as sendable. The shell's Origin, as a
    # browser would send it; the cookie-authenticated endpoints refuse requests without it.
    async with httpx.AsyncClient(
        transport=transport, base_url="https://identity.test", headers={"Origin": ORIGIN}
    ) as http:
        http.app = app  # type: ignore[attr-defined]
        yield http


@pytest.fixture
def make_admin(api_settings: Settings, session: AsyncSession) -> MakeAdmin:
    passwords = PasswordService(password_config(api_settings))

    async def make(
        email: str = "reviewer@shazlo.test",
        *,
        password: str = PASSWORD,
        role: str = "vendor_reviewer",
        is_active: bool = True,
        must_change_password: bool = False,
    ) -> Admin:
        admin = Admin(
            email=email,
            password_hash=await passwords.hash(password),
            display_name="Test Admin",
            is_active=is_active,
            must_change_password=must_change_password,
            roles=[await session.get_one(Role, role)],
        )
        session.add(admin)
        await session.commit()
        return admin

    return make


def refresh_cookie(response: httpx.Response) -> Morsel[str] | None:
    for header in response.headers.get_list("set-cookie"):
        cookie: SimpleCookie = SimpleCookie()
        cookie.load(header)
        if "identity_refresh" in cookie:
            return cookie["identity_refresh"]
    return None


def refresh_token(response: httpx.Response) -> str:
    morsel = refresh_cookie(response)
    assert morsel is not None and morsel.value
    return morsel.value


async def login(client: httpx.AsyncClient, email: str = "reviewer@shazlo.test") -> httpx.Response:
    client.cookies.clear()
    return await client.post("/v1/auth/login", json={"email": email, "password": PASSWORD})


async def refresh_with(client: httpx.AsyncClient, token: str) -> httpx.Response:
    client.cookies.clear()
    return await client.post("/v1/auth/refresh", headers={"Cookie": f"identity_refresh={token}"})


def bearer(response: httpx.Response) -> dict[str, str]:
    return {"Authorization": f"Bearer {response.json()['access_token']}"}


# --- login ---------------------------------------------------------------------------------


async def test_login_returns_token_profile_and_cookie(
    client: httpx.AsyncClient, make_admin: MakeAdmin, session: AsyncSession
) -> None:
    admin = await make_admin()
    response = await login(client)
    assert response.status_code == 200
    body = response.json()
    assert body["token_type"] == "Bearer"
    assert body["expires_in"] == 900
    assert body["must_change_password"] is False
    assert body["admin"] == {
        "id": str(admin.id),
        "email": "reviewer@shazlo.test",
        "display_name": "Test Admin",
        "roles": ["vendor_reviewer"],
        "must_change_password": False,
    }
    assert response.headers["cache-control"] == "no-store"
    await session.refresh(admin)
    assert admin.last_login_at is not None

    claims = jwt.decode(body["access_token"], options={"verify_signature": False})
    assert claims["sub"] == str(admin.id)
    assert claims["aud"] == "identity-api"
    assert claims["roles"] == ["vendor_reviewer"]
    assert "must_change_password" not in claims


async def test_login_email_is_case_insensitive(
    client: httpx.AsyncClient, make_admin: MakeAdmin
) -> None:
    await make_admin()
    assert (await login(client, "  Reviewer@Shazlo.TEST ")).status_code == 200


async def test_access_token_is_accepted_by_a_protected_endpoint(
    client: httpx.AsyncClient, make_admin: MakeAdmin
) -> None:
    await make_admin()
    response = await client.get("/v1/protected", headers=bearer(await login(client)))
    assert response.status_code == 200
    assert response.json() == {"email": "reviewer@shazlo.test"}


async def test_refresh_cookie_attributes(client: httpx.AsyncClient, make_admin: MakeAdmin) -> None:
    await make_admin()
    cookie = refresh_cookie(await login(client))
    assert cookie is not None
    assert cookie["httponly"] is True
    assert cookie["secure"] is True
    assert cookie["samesite"].lower() == "strict"
    assert cookie["path"] == "/v1/auth"
    assert cookie["expires"]


async def test_cookie_flags_follow_settings(
    api_settings: Settings,
    override: Callable[..., Settings],
    session: AsyncSession,
    redis: FakeAsyncRedis,
    make_admin: MakeAdmin,
) -> None:
    await make_admin()
    settings = override(api_settings, cookie_secure=False, cookie_samesite="lax")
    app = create_app(settings, readiness_checks={}, redis=redis)

    async def test_session() -> AsyncIterator[AsyncSession]:
        yield session

    app.dependency_overrides[get_session] = test_session
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://identity.test"
    ) as http:
        cookie = refresh_cookie(await login(http))
    assert cookie is not None
    assert not cookie["secure"]
    assert cookie["samesite"].lower() == "lax"
    assert not cookie["domain"]  # host-only: no Domain attribute, so no other host gets it
    assert cookie["httponly"] is True


async def test_refresh_token_is_never_in_the_body(
    client: httpx.AsyncClient, make_admin: MakeAdmin
) -> None:
    await make_admin()
    response = await login(client)
    token = refresh_token(response)
    assert token not in response.text
    refreshed = await refresh_with(client, token)
    assert refresh_token(refreshed) not in refreshed.text
    assert "refresh" not in json.dumps(list(refreshed.json())).lower()


@pytest.mark.parametrize(
    "email", ["a\x00b@shazlo.test", "\x00\x00\x00", "reviewer@shazlo.test\x00"]
)
async def test_a_nul_in_the_login_email_is_a_422(
    client: httpx.AsyncClient, make_admin: MakeAdmin, email: str
) -> None:
    """Postgres cannot compare text with a NUL in it: the lookup failed, a 500 (and an
    unhandled-error log line) that anyone could cause without signing in."""
    await make_admin()
    response = await client.post("/v1/auth/login", json={"email": email, "password": PASSWORD})
    assert response.status_code == 422
    assert response.json()["error"]["code"] == "validation_error"
    assert refresh_cookie(response) is None
    assert (await login(client)).status_code == 200


@pytest.mark.parametrize(
    ("email", "password", "active"),
    [
        ("reviewer@shazlo.test", "wrong password!!", True),
        ("nobody@shazlo.test", PASSWORD, True),
        ("reviewer@shazlo.test", PASSWORD, False),
    ],
    ids=["wrong-password", "unknown-email", "inactive"],
)
async def test_failed_logins_are_indistinguishable(
    client: httpx.AsyncClient, make_admin: MakeAdmin, email: str, password: str, active: bool
) -> None:
    await make_admin(is_active=active)
    response = await client.post("/v1/auth/login", json={"email": email, "password": password})
    assert response.status_code == 401
    error = response.json()["error"]
    assert (error["code"], error["message"]) == ("invalid_credentials", "Invalid email or password")
    assert refresh_cookie(response) is None


# --- must change password ------------------------------------------------------------------


async def test_must_change_password_limits_the_token(
    client: httpx.AsyncClient, make_admin: MakeAdmin
) -> None:
    await make_admin(must_change_password=True, role="super_admin")
    response = await login(client)
    assert response.status_code == 200
    assert response.json()["must_change_password"] is True
    claims = jwt.decode(response.json()["access_token"], options={"verify_signature": False})
    assert claims["roles"] == []
    assert claims["must_change_password"] is True

    blocked = await client.get("/v1/protected", headers=bearer(response))
    assert blocked.status_code == 403
    assert blocked.json()["error"]["code"] == "password_change_required"


async def test_change_password_unblocks_the_admin(
    client: httpx.AsyncClient, make_admin: MakeAdmin
) -> None:
    await make_admin(must_change_password=True)
    first = await login(client)
    changed = await client.post(
        "/v1/auth/change-password",
        headers=bearer(first),
        json={"current_password": PASSWORD, "new_password": NEW_PASSWORD},
    )
    assert changed.status_code == 200
    assert changed.json()["must_change_password"] is False
    claims = jwt.decode(changed.json()["access_token"], options={"verify_signature": False})
    assert claims["roles"] == ["vendor_reviewer"]
    assert (await client.get("/v1/protected", headers=bearer(changed))).status_code == 200

    # The old password is gone and the new one works.
    old = await client.post(
        "/v1/auth/login", json={"email": "reviewer@shazlo.test", "password": PASSWORD}
    )
    assert old.status_code == 401
    new = await client.post(
        "/v1/auth/login", json={"email": "reviewer@shazlo.test", "password": NEW_PASSWORD}
    )
    assert new.status_code == 200
    assert new.json()["must_change_password"] is False


# --- refresh -------------------------------------------------------------------------------


async def test_refresh_rotates_the_token(client: httpx.AsyncClient, make_admin: MakeAdmin) -> None:
    await make_admin()
    first = refresh_token(await login(client))
    response = await refresh_with(client, first)
    assert response.status_code == 200
    second = refresh_token(response)
    assert second != first
    assert response.headers["cache-control"] == "no-store"
    assert (await client.get("/v1/protected", headers=bearer(response))).status_code == 200
    # The rotated token works in turn.
    assert (await refresh_with(client, second)).status_code == 200


async def test_reusing_a_rotated_token_revokes_the_family(
    client: httpx.AsyncClient, make_admin: MakeAdmin, redis: FakeAsyncRedis
) -> None:
    await make_admin()
    first = refresh_token(await login(client))
    second = refresh_token(await refresh_with(client, first))
    # Used a minute ago, so outside the reuse grace window.
    used_at = float(await redis.get(f"identity:rtu:{hash_token(first)}") or 0)
    await redis.set(f"identity:rtu:{hash_token(first)}", str(used_at - 60), keepttl=True)

    reuse = await refresh_with(client, first)
    assert reuse.status_code == 401
    assert reuse.json()["error"]["code"] == "invalid_refresh_token"
    # The next refresh fails too, even with the token that was legitimately issued.
    assert (await refresh_with(client, second)).status_code == 401


async def test_reuse_within_the_grace_window_conflicts_and_keeps_the_cookie(
    client: httpx.AsyncClient, make_admin: MakeAdmin
) -> None:
    """A second tab refreshed with the same cookie a moment after the first one."""
    await make_admin()
    first = refresh_token(await login(client))
    second = refresh_token(await refresh_with(client, first))

    conflict = await refresh_with(client, first)
    assert conflict.status_code == 409
    assert conflict.json()["error"]["code"] == "refresh_conflict"
    assert conflict.headers["cache-control"] == "no-store"
    # The browser keeps the cookie the first tab received, and the session is intact.
    assert refresh_cookie(conflict) is None
    assert (await refresh_with(client, second)).status_code == 200


async def test_only_the_hash_is_stored_in_redis(
    client: httpx.AsyncClient, make_admin: MakeAdmin, redis: FakeAsyncRedis
) -> None:
    await make_admin()
    token = refresh_token(await login(client))
    keys = [key.decode() if isinstance(key, bytes) else key async for key in redis.scan_iter("*")]
    assert f"identity:rt:{hash_token(token)}" in keys
    assert all(token not in key for key in keys)


async def test_refresh_without_a_cookie_fails_and_clears_it(client: httpx.AsyncClient) -> None:
    client.cookies.clear()
    response = await client.post("/v1/auth/refresh")
    assert response.status_code == 401
    assert response.json()["error"]["code"] == "invalid_refresh_token"
    cleared = refresh_cookie(response)
    assert cleared is not None
    assert cleared.value == ""
    assert cleared["path"] == "/v1/auth"
    assert cleared["max-age"] == "0"


async def test_unknown_refresh_token_fails(client: httpx.AsyncClient) -> None:
    assert (await refresh_with(client, "made-up-token")).status_code == 401


async def test_expired_family_cannot_refresh(
    client: httpx.AsyncClient, make_admin: MakeAdmin, redis: FakeAsyncRedis
) -> None:
    await make_admin()
    token = refresh_token(await login(client))
    family_key = await anext(redis.scan_iter("identity:rf:*"))
    # Past the 30 day limit, even though the key has not been evicted yet.
    await redis.hset(family_key, "expires_at", "1000")
    assert (await refresh_with(client, token)).status_code == 401


async def test_deactivated_admin_cannot_refresh(
    client: httpx.AsyncClient, make_admin: MakeAdmin, session: AsyncSession
) -> None:
    admin = await make_admin()
    token = refresh_token(await login(client))
    admin.is_active = False
    await session.commit()

    assert (await refresh_with(client, token)).status_code == 401
    # The family was revoked, so reactivating the admin does not revive the session.
    admin.is_active = True
    await session.commit()
    assert (await refresh_with(client, token)).status_code == 401


async def test_deactivated_admin_token_is_rejected_by_protected_endpoints(
    client: httpx.AsyncClient, make_admin: MakeAdmin, session: AsyncSession
) -> None:
    admin = await make_admin()
    headers = bearer(await login(client))
    admin.is_active = False
    await session.commit()
    assert (await client.get("/v1/protected", headers=headers)).status_code == 401


async def test_role_changes_apply_on_refresh(
    client: httpx.AsyncClient, make_admin: MakeAdmin, session: AsyncSession
) -> None:
    admin = await make_admin()
    token = refresh_token(await login(client))
    admin.roles = [await session.get_one(Role, "super_admin")]
    await session.commit()
    refreshed = await refresh_with(client, token)
    assert refreshed.json()["admin"]["roles"] == ["super_admin"]
    claims = jwt.decode(refreshed.json()["access_token"], options={"verify_signature": False})
    assert claims["roles"] == ["super_admin"]


REFUSALS = 50


def traceback_depth(error: BaseException) -> int:
    depth, entry = 0, error.__traceback__
    while entry is not None:
        depth, entry = depth + 1, entry.tb_next
    return depth


def deepest_api_error_traceback() -> int:
    """The longest traceback that any ApiError still alive holds."""
    gc.collect()
    return max(
        (traceback_depth(obj) for obj in gc.get_objects() if isinstance(obj, ApiError)),
        default=0,
    )


@pytest.mark.parametrize("cookie", [None, "made-up-token"], ids=["no-cookie", "unknown-token"])
async def test_refused_refreshes_do_not_pile_up_in_a_traceback(
    api_settings: Settings, redis: FakeAsyncRedis, cookie: str | None
) -> None:
    """Python adds the frames of each raise to the traceback of the object it raises. One error
    object shared by every refused refresh, which refresh answers itself (so Starlette never
    clears it), kept the frames of every such request, and the requests and sessions in them,
    for as long as the process ran. An allowed Origin and no cookie is enough to send one."""
    app = create_app(api_settings, readiness_checks={}, redis=redis)
    headers = {"Origin": ORIGIN, **({"Cookie": f"identity_refresh={cookie}"} if cookie else {})}
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="https://identity.test"
    ) as http:
        for _ in range(REFUSALS):
            response = await http.post("/v1/auth/refresh", headers=headers)
            assert response.json()["error"]["code"] == "invalid_refresh_token"
    assert deepest_api_error_traceback() < REFUSALS


# --- logout --------------------------------------------------------------------------------


async def test_logout_revokes_the_family_and_clears_the_cookie(
    client: httpx.AsyncClient, make_admin: MakeAdmin
) -> None:
    await make_admin()
    token = refresh_token(await login(client))
    client.cookies.clear()
    response = await client.post("/v1/auth/logout", headers={"Cookie": f"identity_refresh={token}"})
    assert response.status_code == 204
    cleared = refresh_cookie(response)
    assert cleared is not None
    assert cleared.value == ""
    assert cleared["max-age"] == "0"
    assert (await refresh_with(client, token)).status_code == 401


async def test_logout_without_a_session_is_fine(client: httpx.AsyncClient) -> None:
    client.cookies.clear()
    assert (await client.post("/v1/auth/logout")).status_code == 204


async def test_logout_ends_only_its_own_family(
    client: httpx.AsyncClient, make_admin: MakeAdmin
) -> None:
    await make_admin()
    laptop = refresh_token(await login(client))
    phone = refresh_token(await login(client))
    client.cookies.clear()
    await client.post("/v1/auth/logout", headers={"Cookie": f"identity_refresh={laptop}"})
    assert (await refresh_with(client, laptop)).status_code == 401
    assert (await refresh_with(client, phone)).status_code == 200


# --- access tokens end with a password change (#377) ----------------------------------------


async def test_change_password_ends_the_old_access_tokens(
    client: httpx.AsyncClient, make_admin: MakeAdmin
) -> None:
    await make_admin()
    here = await login(client)
    stolen = bearer(await login(client))
    assert (await client.get("/v1/me", headers=stolen)).status_code == 200

    changed = await client.post(
        "/v1/auth/change-password",
        headers=bearer(here),
        json={"current_password": PASSWORD, "new_password": NEW_PASSWORD},
    )
    assert changed.status_code == 200

    # Every old token fails at once, in the same second as the change too.
    for headers in (stolen, bearer(here)):
        assert (await client.get("/v1/me", headers=headers)).status_code == 401
        assert (await client.get("/v1/protected", headers=headers)).status_code == 401
        exchange = await client.post(
            "/v1/auth/token", headers=headers, json={"audience": "vendor-api"}
        )
        assert exchange.status_code == 401
    # The token the change itself returned works.
    assert (await client.get("/v1/me", headers=bearer(changed))).status_code == 200


async def test_a_token_issued_after_the_change_works(
    client: httpx.AsyncClient, make_admin: MakeAdmin
) -> None:
    await make_admin()
    here = await login(client)
    await client.post(
        "/v1/auth/change-password",
        headers=bearer(here),
        json={"current_password": PASSWORD, "new_password": NEW_PASSWORD},
    )
    client.cookies.clear()
    again = await client.post(
        "/v1/auth/login", json={"email": "reviewer@shazlo.test", "password": NEW_PASSWORD}
    )
    assert again.status_code == 200
    assert (await client.get("/v1/me", headers=bearer(again))).status_code == 200
    # ... and so does a refreshed one.
    refreshed = await refresh_with(client, refresh_token(again))
    assert (await client.get("/v1/me", headers=bearer(refreshed))).status_code == 200


# --- change password ---------------------------------------------------------------------


async def test_change_password_revokes_other_families_and_starts_a_new_one(
    client: httpx.AsyncClient, make_admin: MakeAdmin
) -> None:
    await make_admin()
    other_device = refresh_token(await login(client))
    here = await login(client)
    old_refresh = refresh_token(here)

    changed = await client.post(
        "/v1/auth/change-password",
        headers=bearer(here),
        json={"current_password": PASSWORD, "new_password": NEW_PASSWORD},
    )
    assert changed.status_code == 200
    assert (await refresh_with(client, other_device)).status_code == 401
    assert (await refresh_with(client, old_refresh)).status_code == 401
    # The session started by the change keeps working.
    assert (await refresh_with(client, refresh_token(changed))).status_code == 200


async def test_change_password_needs_the_current_password(
    client: httpx.AsyncClient, make_admin: MakeAdmin
) -> None:
    await make_admin()
    response = await client.post(
        "/v1/auth/change-password",
        headers=bearer(await login(client)),
        json={"current_password": "not the password", "new_password": NEW_PASSWORD},
    )
    assert response.status_code == 400
    assert response.json()["error"]["code"] == "invalid_current_password"


@pytest.mark.parametrize(
    "new_password", ["short", PASSWORD, "reviewer@shazlo.test"], ids=["short", "same", "email"]
)
async def test_change_password_enforces_the_policy(
    client: httpx.AsyncClient, make_admin: MakeAdmin, new_password: str
) -> None:
    await make_admin()
    response = await client.post(
        "/v1/auth/change-password",
        headers=bearer(await login(client)),
        json={"current_password": PASSWORD, "new_password": new_password},
    )
    assert response.status_code == 422
    assert response.json()["error"]["code"] == "weak_password"
    assert new_password not in response.text


RESET_PASSWORD = "a temporary password from the boss"


async def test_a_reset_during_a_password_change_is_not_undone(
    client: httpx.AsyncClient, make_admin: MakeAdmin, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The admin changes their password just as a super admin resets it: the change has checked
    the current password against the row it loaded, and the reset commits while the new
    password is hashed. The reset's temporary password must survive, still to be changed."""
    admin = await make_admin()
    await make_admin("boss@shazlo.test", role="super_admin")
    admin_headers = bearer(await login(client))
    boss_headers = bearer(await login(client, "boss@shazlo.test"))
    hashing, release = asyncio.Event(), asyncio.Event()
    hash_password = PasswordService.hash

    async def paused(self: PasswordService, password: str) -> str:
        if password == NEW_PASSWORD:
            hashing.set()
            await release.wait()
        return await hash_password(self, password)

    monkeypatch.setattr(PasswordService, "hash", paused)
    change = asyncio.create_task(
        client.post(
            "/v1/auth/change-password",
            headers=admin_headers,
            json={"current_password": PASSWORD, "new_password": NEW_PASSWORD},
        )
    )
    await asyncio.wait_for(hashing.wait(), 10)
    reset = await client.post(
        f"/v1/admins/{admin.id}/reset-password",
        headers=boss_headers,
        json={"new_password": RESET_PASSWORD},
    )
    assert reset.status_code == 204
    release.set()
    changed = await change

    assert changed.status_code == 401
    assert changed.json()["error"]["code"] == "invalid_credentials"
    assert refresh_cookie(changed) is None
    client.cookies.clear()
    email = "reviewer@shazlo.test"
    lost = await client.post("/v1/auth/login", json={"email": email, "password": NEW_PASSWORD})
    assert lost.status_code == 401
    kept = await client.post("/v1/auth/login", json={"email": email, "password": RESET_PASSWORD})
    assert kept.status_code == 200
    assert kept.json()["must_change_password"] is True


async def test_a_reset_holding_the_row_lock_wins_over_a_password_change(
    api_settings: Settings, migrated_db: str, redis: FakeAsyncRedis
) -> None:
    """Real Postgres, one connection each, as two requests would have. The reset has updated
    the row and not committed yet when the change re-reads it, so the change waits for the row
    lock and then sees the reset. (A re-read without the lock would see the old hash, and the
    change would overwrite the reset as soon as the reset committed.)"""
    app = create_app(api_settings, readiness_checks={}, redis=redis)
    engine = create_engine(migrated_db)
    sessions = create_sessionmaker(engine)
    passwords = PasswordService(password_config(api_settings))
    email = f"race-{uuid.uuid4().hex[:12]}@shazlo.test"
    try:
        async with sessions() as setup:
            admin = Admin(
                email=email,
                password_hash=await passwords.hash(PASSWORD),
                display_name="Race",
                must_change_password=False,
                roles=[await setup.get_one(Role, "vendor_reviewer")],
            )
            setup.add(admin)
            await setup.commit()
        reset_hash = await passwords.hash(RESET_PASSWORD)
        async with sessions() as changer, sessions() as resetter:
            loaded = await changer.get_one(Admin, admin.id)  # what current_admin loaded
            reset = await resetter.get_one(Admin, admin.id)
            reset.password_hash, reset.must_change_password = reset_hash, True
            await resetter.flush()  # the row is updated and locked, not committed
            change = asyncio.create_task(
                app.state.auth.change_password(changer, loaded, PASSWORD, NEW_PASSWORD)
            )
            await wait_for_a_lock_wait(engine, change)
            await resetter.commit()
            with pytest.raises(ApiError) as error:
                await asyncio.wait_for(change, 10)
        assert error.value.code == "invalid_credentials"
        async with sessions() as check:
            row = await check.get_one(Admin, admin.id)
            assert (row.password_hash, row.must_change_password) == (reset_hash, True)
    finally:
        async with engine.begin() as connection:
            await connection.execute(text("DELETE FROM admins WHERE email = :e"), {"e": email})
        await engine.dispose()


async def wait_for_a_lock_wait(engine: AsyncEngine, task: asyncio.Task[Any]) -> None:
    """Returns once some connection waits for a row lock (the change, behind the reset)."""
    async with engine.connect() as watcher:
        for _ in range(200):
            assert not task.done(), "the change finished without waiting for the reset's lock"
            waiting = await watcher.scalar(
                text(
                    "SELECT count(*) FROM pg_stat_activity "
                    "WHERE datname = current_database() AND wait_event_type = 'Lock'"
                )
            )
            if waiting:
                return
            await asyncio.sleep(0.05)
    raise AssertionError("nothing waited for the reset's row lock")


async def test_change_password_needs_an_access_token(client: httpx.AsyncClient) -> None:
    response = await client.post(
        "/v1/auth/change-password",
        json={"current_password": PASSWORD, "new_password": NEW_PASSWORD},
    )
    assert response.status_code == 401
    assert response.headers["www-authenticate"] == "Bearer"


# --- tokens, CORS, logs --------------------------------------------------------------------


@pytest.mark.parametrize("header", ["Bearer garbage", "Basic abc", "Bearer "])
async def test_bad_bearer_tokens_are_rejected(client: httpx.AsyncClient, header: str) -> None:
    response = await client.get("/v1/protected", headers={"Authorization": header})
    assert response.status_code == 401


async def test_cors_allows_only_configured_origins(client: httpx.AsyncClient) -> None:
    def preflight(origin: str) -> Any:
        return client.options(
            "/v1/auth/login",
            headers={"Origin": origin, "Access-Control-Request-Method": "POST"},
        )

    allowed = await preflight(ORIGIN)
    assert allowed.headers["access-control-allow-origin"] == ORIGIN
    assert allowed.headers["access-control-allow-credentials"] == "true"

    denied = await preflight("https://evil.test")
    assert denied.status_code == 400
    assert "access-control-allow-origin" not in denied.headers

    simple = await client.post(
        "/v1/auth/login",
        json={"email": "a@b.test", "password": "x"},
        headers={"Origin": "https://evil.test"},
    )
    assert "access-control-allow-origin" not in simple.headers


async def test_tokens_are_never_logged(
    client: httpx.AsyncClient, make_admin: MakeAdmin, caplog: pytest.LogCaptureFixture
) -> None:
    await make_admin()
    caplog.set_level(logging.DEBUG)
    response = await login(client)
    token = refresh_token(response)
    await refresh_with(client, token)
    await refresh_with(client, token)  # reuse is logged as a warning
    assert caplog.records
    for record in caplog.records:
        text = json.dumps(record.__dict__, default=str)
        assert token not in text
        assert response.json()["access_token"] not in text
    assert any("reuse" in record.getMessage() for record in caplog.records)
