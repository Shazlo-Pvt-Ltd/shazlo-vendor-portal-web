"""A session that was ended stays ended, whatever Redis did (ADR 0009, migration 0018).

Disabling a user and setting a password commit to the database and then end the refresh families
in Redis. A family that Redis was not told about must be refused anyway: it carries the user's
`session_version` of when it started. A vendor's status has no such version (the admin app may
not write `vendor_users`), so approving a suspended or rejected vendor again ends whatever
family is left before it commits.
"""

import uuid
from collections.abc import AsyncIterator, Callable
from typing import Any

import httpx
import pytest
from conftest import Tenants
from fakeredis import FakeAsyncRedis
from redis.exceptions import ConnectionError as RedisConnectionError
from shazlo_security.passwords import PasswordService
from shazlo_security.refresh_tokens import RefreshTokenStore, Rotation
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm.attributes import set_committed_value
from support import (
    EMAIL,
    NEW_PASSWORD,
    ORIGIN,
    PASSWORD,
    Account,
    Api,
    RecordingSender,
    make_account,
    make_api,
    record_emails,
    set_vendor_status,
    token_of,
)

from vendor_api.core.security import password_config
from vendor_api.core.settings import Settings
from vendor_api.db.models import Vendor, VendorStatus, VendorUser, VendorUserRole
from vendor_api.services.auth import AuthService
from vendor_api.services.team import TeamService

STAFF = "ravi@atelier.test"
THIRD_PASSWORD = "a third long passphrase"  # noqa: S105
REAL_REVOKE_ALL = RefreshTokenStore.revoke_all
REAL_ROTATE = RefreshTokenStore.rotate
REAL_START_FAMILY = RefreshTokenStore.start_family


@pytest.fixture
def api_settings(settings: Settings, override: Any) -> Settings:
    result: Settings = override(
        settings,
        jwt_issuer="https://vendor-api.test",
        cors_allowed_origins=[ORIGIN],
        argon2_memory_cost_kib=8,
        argon2_time_cost=1,
        refresh_reuse_grace_seconds=0,
    )
    return result


@pytest.fixture
async def redis() -> AsyncIterator[FakeAsyncRedis]:
    client = FakeAsyncRedis()
    yield client
    await client.flushall()
    await client.aclose()


@pytest.fixture
def hasher(api_settings: Settings) -> PasswordService:
    return PasswordService(password_config(api_settings))


@pytest.fixture
async def account(session: AsyncSession, hasher: PasswordService) -> Account:
    return await make_account(session, hasher)


@pytest.fixture
async def staff(session: AsyncSession, hasher: PasswordService, account: Account) -> Account:
    return await make_account(
        session, hasher, email=STAFF, role=VendorUserRole.STAFF, vendor=account.vendor
    )


@pytest.fixture
async def api(
    api_settings: Settings, session: AsyncSession, redis: FakeAsyncRedis
) -> AsyncIterator[Api]:
    async for api in make_api(api_settings, session, redis):
        yield api


@pytest.fixture
def sender(api: Api) -> RecordingSender:
    return record_emails(api)


async def sign_in(api: Api, email: str = EMAIL, password: str = PASSWORD) -> tuple[str, str]:
    """(access token, refresh token)."""
    response = await api.login(email, password)
    assert response.status_code == 200, response.text
    return response.json()["access_token"], token_of(response)


async def patch_user(api: Api, access: str, user_id: uuid.UUID, disabled: bool) -> httpx.Response:
    return await api.http.patch(
        f"/v1/vendor/users/{user_id}",
        json={"disabled": disabled},
        headers={"Authorization": f"Bearer {access}"},
    )


async def reset_link(api: Api, sender: RecordingSender, email: str = EMAIL) -> str:
    response = await api.http.post("/v1/auth/forgot-password", json={"email": email})
    assert response.status_code == 202
    return sender.tokens()[-1]


async def set_password(api: Api, token: str, password: str = NEW_PASSWORD) -> httpx.Response:
    return await api.http.post("/v1/auth/set-password", json={"token": token, "password": password})


def redis_fails(patch: pytest.MonkeyPatch) -> None:
    async def down(store: RefreshTokenStore, subject_id: uuid.UUID) -> int:
        raise RedisConnectionError("redis is down")

    patch.setattr(RefreshTokenStore, "revoke_all", down)


def redis_fails_after_a_racing_login(patch: pytest.MonkeyPatch) -> list[str]:
    """The first `revoke_all` of a subject works; a session then starts as a login that had read
    the database before the change would start it; every later `revoke_all` fails. Returns the
    refresh tokens of those sessions: nothing but the database can refuse them."""
    survivors: list[str] = []
    seen: set[uuid.UUID] = set()

    async def revoke_all(store: RefreshTokenStore, subject_id: uuid.UUID) -> int:
        if subject_id in seen:
            raise RedisConnectionError("redis is down")
        seen.add(subject_id)
        generation = await REAL_REVOKE_ALL(store, subject_id)
        survivors.append((await REAL_START_FAMILY(store, subject_id, generation)).token)
        return generation

    patch.setattr(RefreshTokenStore, "revoke_all", revoke_all)
    return survivors


# --- Disabling a team member -------------------------------------------------------------


async def test_a_session_redis_kept_does_not_return_when_the_user_is_enabled(
    api: Api, account: Account, staff: Account, monkeypatch: pytest.MonkeyPatch
) -> None:
    owner, _ = await sign_in(api)
    _, kept = await sign_in(api, STAFF)
    with monkeypatch.context() as patch:
        redis_fails(patch)
        with pytest.raises(RedisConnectionError):
            await patch_user(api, owner, staff.user.id, True)
    assert (await api.login(STAFF)).status_code == 401  # disabled all the same
    assert (await patch_user(api, owner, staff.user.id, False)).status_code == 200

    assert (await api.refresh(kept)).status_code == 401
    _, fresh = await sign_in(api, STAFF)
    assert (await api.refresh(fresh)).status_code == 200


async def test_disabling_and_enabling_leave_the_others_signed_in(
    api: Api, account: Account, staff: Account
) -> None:
    owner, owners_refresh = await sign_in(api)
    assert (await patch_user(api, owner, staff.user.id, True)).status_code == 200
    assert (await patch_user(api, owner, staff.user.id, False)).status_code == 200
    assert (await api.refresh(owners_refresh)).status_code == 200


async def test_enabling_a_user_who_is_not_disabled_ends_nothing(
    api: Api, account: Account, staff: Account
) -> None:
    owner, _ = await sign_in(api)
    _, refresh = await sign_in(api, STAFF)
    assert (await patch_user(api, owner, staff.user.id, False)).status_code == 200
    assert (await api.refresh(refresh)).status_code == 200


async def test_a_login_overtaken_by_disable_and_enable_gets_a_dead_session(
    api: Api,
    account: Account,
    staff: Account,
    session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The login has verified the password and committed; the owner disables and enables the user
    (Redis missing both) before the login writes its family."""
    team: TeamService = api.app.state.team

    async def overtaken(
        store: RefreshTokenStore, subject_id: uuid.UUID, *args: Any, **kwargs: Any
    ) -> Any:
        for disabled in (True, False):
            await team.set_disabled(
                session, account.vendor.id, account.user.id, subject_id, disabled=disabled
            )
        return await REAL_START_FAMILY(store, subject_id, *args, **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(RefreshTokenStore, "start_family", overtaken)
        response = await api.login(STAFF)
    assert response.status_code == 200
    assert (await api.refresh(token_of(response))).status_code == 401


# --- A new password ----------------------------------------------------------------------


async def test_a_session_redis_kept_is_refused_after_a_password_change(
    api: Api, account: Account, monkeypatch: pytest.MonkeyPatch
) -> None:
    access, before = await sign_in(api)
    with monkeypatch.context() as patch:
        survivors = redis_fails_after_a_racing_login(patch)
        with pytest.raises(RedisConnectionError):
            await api.change_password(access)
    assert (await api.login(EMAIL, NEW_PASSWORD)).status_code == 200  # the change was saved
    for token in (before, *survivors):
        assert (await api.refresh(token)).status_code == 401


async def test_a_session_redis_kept_is_refused_after_a_reset(
    api: Api, account: Account, sender: RecordingSender, monkeypatch: pytest.MonkeyPatch
) -> None:
    _, before = await sign_in(api)
    link = await reset_link(api, sender)
    with monkeypatch.context() as patch:
        survivors = redis_fails_after_a_racing_login(patch)
        with pytest.raises(RedisConnectionError):
            await set_password(api, link)
    assert (await api.login(EMAIL, NEW_PASSWORD)).status_code == 200
    for token in (before, *survivors):
        assert (await api.refresh(token)).status_code == 401


async def test_a_change_that_cannot_end_the_sessions_first_saves_nothing(
    api: Api, account: Account, monkeypatch: pytest.MonkeyPatch
) -> None:
    access, before = await sign_in(api)
    with monkeypatch.context() as patch:
        redis_fails(patch)
        with pytest.raises(RedisConnectionError):
            await api.change_password(access)
    assert (await api.login(EMAIL, NEW_PASSWORD)).status_code == 401
    assert (await api.refresh(before)).status_code == 200  # nothing changed, nothing ended


async def test_the_session_of_a_change_and_later_logins_refresh(
    api: Api, account: Account, sender: RecordingSender
) -> None:
    access, _ = await sign_in(api)
    changed = await api.change_password(access)
    assert changed.status_code == 200
    again = await api.refresh(token_of(changed))
    assert again.status_code == 200
    assert (await api.refresh(token_of(again))).status_code == 200

    assert (
        await set_password(api, await reset_link(api, sender), THIRD_PASSWORD)
    ).status_code == 204
    _, fresh = await sign_in(api, EMAIL, THIRD_PASSWORD)
    assert (await api.refresh(fresh)).status_code == 200


async def test_a_change_overtaken_by_a_reset_is_refused(
    api: Api,
    account: Account,
    sender: RecordingSender,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The request read the user, then a reset committed: the token that asked is over, and the
    change must not put its password over the reset's."""
    access, _ = await sign_in(api)
    link = await reset_link(api, sender)
    sessions: AuthService = api.app.state.sessions
    real_change = sessions.change_password

    async def after_a_reset(db: AsyncSession, user: VendorUser, *args: Any, **kwargs: Any) -> Any:
        stale, version = user.password_hash, user.session_version
        assert (await set_password(api, link, THIRD_PASSWORD)).status_code == 204
        # As another process would hold it.
        set_committed_value(user, "password_hash", stale)
        set_committed_value(user, "session_version", version)
        return await real_change(db, user, *args, **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(sessions, "change_password", after_a_reset)
        response = await api.change_password(access)
    assert response.status_code == 401, response.text
    assert response.json()["error"]["code"] == "invalid_credentials"
    assert (await api.login(EMAIL, NEW_PASSWORD)).status_code == 401
    assert (await api.login(EMAIL, THIRD_PASSWORD)).status_code == 200


async def test_a_reset_ends_the_access_tokens_issued_before(
    api: Api, account: Account, sender: RecordingSender
) -> None:
    access, _ = await sign_in(api)
    link = await reset_link(api, sender)
    assert (await api.me(access)).status_code == 200  # asking for the link ends nothing
    assert (await set_password(api, link)).status_code == 204
    sent = len(sender.tokens())

    assert (await api.me(access)).status_code == 401
    invite = await api.http.post(
        "/v1/vendor/users",
        json={"email": "someone@atelier.test"},
        headers={"Authorization": f"Bearer {access}"},
    )
    assert invite.status_code == 401
    assert len(sender.tokens()) == sent  # no invite went out

    fresh, _ = await sign_in(api, password=NEW_PASSWORD)
    assert (await api.me(fresh)).status_code == 200


async def test_enabling_a_user_does_not_bring_their_old_access_token_back(
    api: Api, account: Account, staff: Account
) -> None:
    owner, _ = await sign_in(api)
    old, _ = await sign_in(api, STAFF)
    for disabled in (True, False):
        assert (await patch_user(api, owner, staff.user.id, disabled)).status_code == 200
        assert (await api.me(old)).status_code == 401
    fresh, _ = await sign_in(api, STAFF)
    assert (await api.me(fresh)).status_code == 200
    assert (await api.me(owner)).status_code == 200  # the owner's own is untouched


# --- Refreshing while something ends the session -----------------------------------------


async def test_a_refresh_overtaken_by_the_end_of_all_sessions_gets_nothing(
    api: Api, account: Account, monkeypatch: pytest.MonkeyPatch
) -> None:
    _, token = await sign_in(api)

    async def overtaken(store: RefreshTokenStore, presented: str) -> Rotation:
        rotation = await REAL_ROTATE(store, presented)
        await REAL_REVOKE_ALL(store, rotation.subject_id)
        return rotation

    with monkeypatch.context() as patch:
        patch.setattr(RefreshTokenStore, "rotate", overtaken)
        assert (await api.refresh(token)).status_code == 401


async def test_sessions_from_before_the_deploy_still_refresh(
    api: Api, account: Account, session: AsyncSession
) -> None:
    # What the code before 0018 wrote: a family with no subject version, for a user at 0.
    store: RefreshTokenStore = api.app.state.sessions._refresh_tokens
    old = await store.start_family(account.user.id, await store.generation(account.user.id))
    await api.redis.hdel(f"vendor:rf:{old.family_id}", "subject_version")
    assert (await api.refresh(old.token)).status_code == 200


# --- A vendor that comes back ------------------------------------------------------------


@pytest.fixture
def portal(tenants: Tenants, override: Callable[..., Settings]) -> Tenants:
    tenants.api.app.state.settings = override(
        tenants.api.app.state.settings, cors_allowed_origins=[ORIGIN]
    )
    return tenants


async def act(tenants: Tenants, vendor_id: uuid.UUID, action: str) -> httpx.Response:
    return await tenants.api.http.post(
        f"/v1/admin/vendors/{vendor_id}/{action}",
        json={"reason": "Because"},
        headers={"Authorization": f"Bearer {tenants.admin_token}"},
    )


async def status_of(session: AsyncSession, vendor_id: uuid.UUID) -> str:
    status = await session.scalar(select(Vendor.status).where(Vendor.id == vendor_id))
    assert status is not None
    return status


@pytest.mark.parametrize(
    ("before", "action", "after"),
    [
        (VendorStatus.APPROVED, "suspend", VendorStatus.SUSPENDED),
        (VendorStatus.PENDING, "reject", VendorStatus.REJECTED),
    ],
)
async def test_a_session_from_before_does_not_return_with_the_vendor(
    portal: Tenants,
    session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
    before: VendorStatus,
    action: str,
    after: VendorStatus,
) -> None:
    vendor_id, email = portal.a.vendor.id, portal.a.owner.email
    await set_vendor_status(session, portal.a.vendor, before)
    await sign_in(portal.api, email)
    with monkeypatch.context() as patch:
        survivors = redis_fails_after_a_racing_login(patch)
        assert (await act(portal, vendor_id, action)).status_code == 200
    assert survivors

    # Approving again with Redis down changes nothing.
    with monkeypatch.context() as patch:
        redis_fails(patch)
        with pytest.raises(RedisConnectionError):
            await act(portal, vendor_id, "approve")
    assert await status_of(session, vendor_id) == after

    assert (await act(portal, vendor_id, "approve")).status_code == 200
    for token in survivors:
        assert (await portal.api.refresh(token)).status_code == 401
    _, fresh = await sign_in(portal.api, email)
    assert (await portal.api.refresh(fresh)).status_code == 200


async def test_approving_an_applicant_leaves_them_signed_in(portal: Tenants) -> None:
    _, token = await sign_in(portal.api, portal.a.owner.email)
    assert (await act(portal, portal.a.vendor.id, "approve")).status_code == 200
    assert (await portal.api.refresh(token)).status_code == 200


async def session_version(session: AsyncSession, user_id: uuid.UUID) -> int:
    query = select(VendorUser.session_version).where(VendorUser.id == user_id)
    return (await session.execute(query)).scalar_one()


async def test_disabling_moves_the_session_version_on_in_the_same_transaction(
    api: Api, account: Account, staff: Account, session: AsyncSession
) -> None:
    owner, _ = await sign_in(api)
    staff_id = staff.user.id
    before = await session_version(session, staff_id)
    assert (await patch_user(api, owner, staff_id, True)).status_code == 200
    assert await session_version(session, staff_id) == before + 1


async def test_a_login_that_sees_the_new_version_before_saving_keeps_its_session(
    api: Api,
    account: Account,
    session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The version moved on between the login's first read of the user and its locked re-read: the
    session belongs to the new version and must not be born dead."""
    real_verify = PasswordService.verify_login

    async def moved_on_meanwhile(passwords: PasswordService, *args: Any) -> Any:
        result = await real_verify(passwords, *args)
        await session.execute(
            update(VendorUser)
            .where(VendorUser.id == account.user.id)
            .values(session_version=VendorUser.session_version + 2)
            .execution_options(synchronize_session=False)
        )
        return result

    with monkeypatch.context() as patch:
        patch.setattr(PasswordService, "verify_login", moved_on_meanwhile)
        _, refresh = await sign_in(api)
    assert (await api.refresh(refresh)).status_code == 200
