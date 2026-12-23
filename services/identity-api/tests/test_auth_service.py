"""AuthService races against Redis (fakeredis), with a stand-in for the database.

The database tests in test_auth_api.py need Postgres; these pin the ordering that keeps a login
with the old password from outliving a password change, which only needs one admin row.
"""

import asyncio
import uuid
from collections.abc import AsyncIterator, Callable
from typing import Any, cast

import jwt
import pytest
from fakeredis import FakeAsyncRedis
from redis.exceptions import ConnectionError as RedisConnectionError
from shazlo_security.keys import load_keyring
from shazlo_security.passwords import PasswordCheck, PasswordService
from shazlo_security.refresh_tokens import (
    InvalidRefreshTokenError,
    RefreshSession,
    RefreshTokenStore,
)
from sqlalchemy.ext.asyncio import AsyncSession

from identity_api.core.errors import ApiError
from identity_api.core.security import (
    key_ring_config,
    password_config,
    refresh_token_config,
    token_issuer,
)
from identity_api.core.settings import Settings
from identity_api.db.models import Admin
from identity_api.services.auth import AuthService, AuthSession

ADMIN_ID = uuid.UUID("11111111-2222-3333-4444-555555555555")
EMAIL = "reviewer@shazlo.test"
PASSWORD = "correct horse battery"
NEW_PASSWORD = "another long passphrase"


class FakeDatabase:
    """One `admins` row. Each FakeSession reads it on load and refresh and writes it on commit."""

    def __init__(self, password_hash: str) -> None:
        self.row: dict[str, Any] = {
            "password_hash": password_hash,
            "is_active": True,
            "must_change_password": False,
            "session_version": 0,
        }

    def session(self) -> AsyncSession:
        return cast(AsyncSession, FakeSession(self))


class FakeSession:
    def __init__(self, database: FakeDatabase) -> None:
        self._database = database
        self._admin: Admin | None = None
        self.locked_reads: list[bool] = []

    async def scalar(self, _statement: object) -> Admin:
        return self.load()

    async def get(self, _model: object, _id: object) -> Admin:
        return self.load()

    async def refresh(
        self, admin: Admin, attribute_names: list[str], with_for_update: bool = False
    ) -> None:
        self.locked_reads.append(with_for_update)
        for name in attribute_names:
            setattr(admin, name, self._database.row[name])

    async def commit(self) -> None:
        if self._admin is not None:
            for name in self._database.row:
                self._database.row[name] = getattr(self._admin, name)

    async def rollback(self) -> None:
        pass

    def load(self) -> Admin:
        self._admin = Admin(
            id=ADMIN_ID,
            email=EMAIL,
            display_name="Test Admin",
            roles=[],
            **self._database.row,
        )
        return self._admin


@pytest.fixture
def fast_settings(settings: Settings, override: Callable[..., Settings]) -> Settings:
    return override(settings, argon2_memory_cost_kib=8, argon2_time_cost=1)


@pytest.fixture
async def redis() -> AsyncIterator[FakeAsyncRedis]:
    client = FakeAsyncRedis()
    yield client
    await client.flushall()
    await client.aclose()


@pytest.fixture
def passwords(fast_settings: Settings) -> PasswordService:
    return PasswordService(password_config(fast_settings))


@pytest.fixture
def store(redis: FakeAsyncRedis, fast_settings: Settings) -> RefreshTokenStore:
    return RefreshTokenStore(redis, refresh_token_config(fast_settings))


@pytest.fixture
def auth(
    fast_settings: Settings, passwords: PasswordService, store: RefreshTokenStore
) -> AuthService:
    issuer = token_issuer(fast_settings, load_keyring(key_ring_config(fast_settings)))
    return AuthService(fast_settings, passwords, issuer, store)


@pytest.fixture
async def database(passwords: PasswordService) -> FakeDatabase:
    return FakeDatabase(await passwords.hash(PASSWORD))


async def change_password(auth: AuthService, database: FakeDatabase) -> AuthSession:
    db = FakeSession(database)
    return await auth.change_password(cast(AsyncSession, db), db.load(), PASSWORD, NEW_PASSWORD)


async def assert_dead(store: RefreshTokenStore, session: RefreshSession) -> None:
    with pytest.raises(InvalidRefreshTokenError):
        await store.rotate(session.token)


async def test_password_change_during_the_password_check_fails_the_login(
    auth: AuthService,
    database: FakeDatabase,
    passwords: PasswordService,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The login loaded the old hash and verifies the old password; the change commits now."""
    verify = passwords.verify_login
    changed: list[AuthSession] = []
    racing = False

    async def verify_then_change(stored_hash: str | None, password: str) -> PasswordCheck:
        nonlocal racing
        check = await verify(stored_hash, password)
        if not racing:  # the login's check, not the one inside change_password
            racing = True
            changed.append(await change_password(auth, database))
        return check

    monkeypatch.setattr(passwords, "verify_login", verify_then_change)
    with pytest.raises(ApiError) as error:
        await auth.login(database.session(), EMAIL, PASSWORD)
    assert error.value.code == "invalid_credentials"
    # The session the password change started is unaffected.
    assert (await auth.refresh(database.session(), changed[0].refresh.token)).admin.id == ADMIN_ID


async def test_password_change_before_the_family_starts_fails_the_login(
    auth: AuthService,
    database: FakeDatabase,
    store: RefreshTokenStore,
    redis: FakeAsyncRedis,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The change commits and revokes after the login's checks, before its family exists."""
    start_family = store.start_family
    changed: list[AuthSession] = []
    racing = False

    async def change_then_start(*args: Any, **kwargs: Any) -> RefreshSession:
        nonlocal racing
        if not racing:  # the login's family, not the one change_password starts
            racing = True
            changed.append(await change_password(auth, database))
        return await start_family(*args, **kwargs)

    monkeypatch.setattr(store, "start_family", change_then_start)
    with pytest.raises(ApiError) as error:
        await auth.login(database.session(), EMAIL, PASSWORD)
    assert error.value.code == "invalid_credentials"
    families = {
        f.decode() if isinstance(f, bytes) else f
        for f in await redis.smembers(f"identity:ra:{ADMIN_ID}")
    }
    assert families == {changed[0].refresh.family_id}


async def test_password_change_after_login_ends_its_session(
    auth: AuthService, database: FakeDatabase, store: RefreshTokenStore
) -> None:
    logged_in = await auth.login(database.session(), EMAIL, PASSWORD)
    await change_password(auth, database)
    await assert_dead(store, logged_in.refresh)


async def test_concurrent_login_and_password_change_never_leave_an_old_session(
    auth: AuthService, database: FakeDatabase, store: RefreshTokenStore
) -> None:
    login, changed = await asyncio.gather(
        auth.login(database.session(), EMAIL, PASSWORD),
        change_password(auth, database),
        return_exceptions=True,
    )
    assert isinstance(changed, AuthSession)
    if isinstance(login, AuthSession):
        await assert_dead(store, login.refresh)
    else:
        assert isinstance(login, ApiError)
        assert login.code == "invalid_credentials"
    assert (await auth.refresh(database.session(), changed.refresh.token)).admin.id == ADMIN_ID


RESET_PASSWORD = "a temporary password from a super admin"


@pytest.mark.parametrize("interleaved", ["reset", "deactivation", "deactivation and reactivation"])
async def test_a_reset_or_deactivation_during_a_password_change_wins(
    auth: AuthService,
    database: FakeDatabase,
    passwords: PasswordService,
    monkeypatch: pytest.MonkeyPatch,
    interleaved: str,
) -> None:
    """The change loaded the row and verified the current password; while it hashes the new
    one, a super admin's reset (or a deactivation) commits. The change must not overwrite it.

    Each of them moves `session_version` on, which ends the token that asked for the change: a
    deactivation followed by a reactivation leaves the hash and `is_active` as they were, and
    only the version tells that the asking token is no longer a session (#377)."""
    hash_password = passwords.hash
    reset_hash = await passwords.hash(RESET_PASSWORD)
    by_case: dict[str, dict[str, Any]] = {
        "reset": {"password_hash": reset_hash, "must_change_password": True},
        "deactivation": {"is_active": False},
        "deactivation and reactivation": {},
    }
    changes = {**by_case[interleaved], "session_version": 1}

    async def commit_meanwhile(password: str) -> str:
        if password == NEW_PASSWORD:
            database.row.update(changes)
        return await hash_password(password)

    monkeypatch.setattr(passwords, "hash", commit_meanwhile)
    before = dict(database.row)
    db = FakeSession(database)
    with pytest.raises(ApiError) as error:
        await auth.change_password(cast(AsyncSession, db), db.load(), PASSWORD, NEW_PASSWORD)
    assert error.value.code == "invalid_credentials"
    assert database.row == {**before, **changes}
    # The re-read locks the row, so a reset cannot commit between it and this commit either.
    assert db.locked_reads == [True]


async def test_a_password_change_with_nothing_in_between_still_works(
    auth: AuthService, database: FakeDatabase, passwords: PasswordService
) -> None:
    await change_password(auth, database)
    assert (await passwords.verify_login(database.row["password_hash"], NEW_PASSWORD)).ok
    assert database.row["must_change_password"] is False
    # Every access token issued before the change is of the old version now (#377).
    assert database.row["session_version"] == 1


async def test_concurrent_refreshes_return_a_conflict_not_a_revocation(
    auth: AuthService, database: FakeDatabase
) -> None:
    session = await auth.login(database.session(), EMAIL, PASSWORD)
    results = await asyncio.gather(
        auth.refresh(database.session(), session.refresh.token),
        auth.refresh(database.session(), session.refresh.token),
        return_exceptions=True,
    )
    winners = [r for r in results if isinstance(r, AuthSession)]
    errors = [r for r in results if isinstance(r, ApiError)]
    assert len(winners) == 1
    assert [(e.status_code, e.code) for e in errors] == [(409, "refresh_conflict")]
    assert await auth.refresh(database.session(), winners[0].refresh.token)


# --- refreshes racing a password change (#377) -------------------------------------------------
#
# A thief who holds a refresh cookie (or the old password, and so a family of their own) refreshes
# at the moment the admin changes their password. Whatever that refresh gets must not be a session
# of the new `session_version`: that token would outlive the change it raced.


def token_version(session: AuthSession) -> int:
    version: int = jwt.decode(session.access.token, options={"verify_signature": False})[
        "session_version"
    ]
    return version


def assert_not_a_current_session(outcome: object, database: FakeDatabase) -> None:
    if isinstance(outcome, AuthSession):
        assert token_version(outcome) != database.row["session_version"]
    else:
        assert isinstance(outcome, ApiError), outcome
        assert outcome.code == "invalid_refresh_token"


async def outcome_of(refresh: Any) -> object:
    try:
        return await refresh
    except ApiError as error:
        return error


@pytest.mark.parametrize("interleaved", ["password change", "deactivation and reactivation"])
async def test_a_refresh_that_rotated_before_a_change_gets_no_token_of_the_new_version(
    auth: AuthService,
    database: FakeDatabase,
    store: RefreshTokenStore,
    monkeypatch: pytest.MonkeyPatch,
    interleaved: str,
) -> None:
    """The thief's token rotates while its family is still alive; the change (sessions ended,
    version moved on) completes before the refresh reads the admin row."""
    thief = await auth.login(database.session(), EMAIL, PASSWORD)
    rotate = store.rotate

    async def rotate_then_change(token: str) -> Any:
        rotation = await rotate(token)
        if interleaved == "password change":
            await change_password(auth, database)
        else:  # what AdminService does: commit the version, end the families; then reactivate
            database.row["session_version"] += 1
            await store.revoke_all(ADMIN_ID)
        return rotation

    monkeypatch.setattr(store, "rotate", rotate_then_change)
    outcome = await outcome_of(auth.refresh(database.session(), thief.refresh.token))
    assert database.row["session_version"] == 1
    assert_not_a_current_session(outcome, database)


async def test_a_refresh_during_a_password_change_gets_no_token_of_the_new_version(
    auth: AuthService,
    database: FakeDatabase,
    store: RefreshTokenStore,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The thief's refresh runs while the change ends the families: after the change's checks,
    before its families are gone."""
    thief = await auth.login(database.session(), EMAIL, PASSWORD)
    revoke_all = store.revoke_all
    outcomes: list[object] = []

    async def refresh_first(subject_id: uuid.UUID) -> int:
        if not outcomes:
            outcomes.append(await outcome_of(auth.refresh(database.session(), thief.refresh.token)))
        return await revoke_all(subject_id)

    monkeypatch.setattr(store, "revoke_all", refresh_first)
    changed = await change_password(auth, database)
    assert token_version(changed) == database.row["session_version"] == 1
    assert_not_a_current_session(outcomes[0], database)


async def test_a_password_change_that_cannot_end_the_sessions_changes_nothing(
    auth: AuthService,
    database: FakeDatabase,
    store: RefreshTokenStore,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Redis fails while the change ends the families, before the commit: the admin gets an
    error and nothing changed, so they try again with the password they have."""
    thief = await auth.login(database.session(), EMAIL, PASSWORD)

    async def redis_down(_subject_id: uuid.UUID) -> int:
        raise RedisConnectionError("Redis is down")

    monkeypatch.setattr(store, "revoke_all", redis_down)
    before = dict(database.row)
    with pytest.raises(RedisConnectionError):
        await change_password(auth, database)
    assert database.row == before
    monkeypatch.undo()
    refreshed = await auth.refresh(database.session(), thief.refresh.token)
    assert token_version(refreshed) == 0


# --- a reset whose families could not be ended (#383) -----------------------------------------


def commit_a_reset(database: FakeDatabase) -> None:
    """What `AdminService.reset_password` commits, with Redis failing right after it: the new
    version is in the database, and nothing in Redis has changed."""
    database.row["session_version"] += 1


async def test_a_login_overtaken_by_a_reset_redis_missed_gets_no_lasting_session(
    auth: AuthService,
    database: FakeDatabase,
    store: RefreshTokenStore,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The reset commits after the login's checks and before its family exists. The generation
    did not move, so the family starts: it is of the old version, and no refresh accepts it."""
    start_family = store.start_family

    async def reset_then_start(*args: Any, **kwargs: Any) -> RefreshSession:
        commit_a_reset(database)
        return await start_family(*args, **kwargs)

    monkeypatch.setattr(store, "start_family", reset_then_start)
    logged_in = await auth.login(database.session(), EMAIL, PASSWORD)
    monkeypatch.undo()
    assert token_version(logged_in) != database.row["session_version"]
    with pytest.raises(ApiError) as error:
        await auth.refresh(database.session(), logged_in.refresh.token)
    assert error.value.code == "invalid_refresh_token"


async def test_a_refresh_that_rotated_before_a_reset_redis_missed_is_dead_afterwards(
    auth: AuthService,
    database: FakeDatabase,
    store: RefreshTokenStore,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    thief = await auth.login(database.session(), EMAIL, PASSWORD)
    rotate = store.rotate
    rotated: list[str] = []

    async def rotate_then_reset(token: str) -> Any:
        rotation = await rotate(token)
        rotated.append(rotation.session.token)
        commit_a_reset(database)
        return rotation

    monkeypatch.setattr(store, "rotate", rotate_then_reset)
    with pytest.raises(ApiError) as error:
        await auth.refresh(database.session(), thief.refresh.token)
    assert error.value.code == "invalid_refresh_token"
    monkeypatch.undo()
    await assert_dead(store, RefreshSession(rotated[0], "", thief.refresh.expires_at))


async def test_a_reset_between_the_change_commit_and_its_new_session_ends_that_session(
    auth: AuthService,
    database: FakeDatabase,
    store: RefreshTokenStore,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    start_family = store.start_family

    async def reset_then_start(*args: Any, **kwargs: Any) -> RefreshSession:
        commit_a_reset(database)
        return await start_family(*args, **kwargs)

    monkeypatch.setattr(store, "start_family", reset_then_start)
    changed = await change_password(auth, database)
    monkeypatch.undo()
    with pytest.raises(ApiError) as error:
        await auth.refresh(database.session(), changed.refresh.token)
    assert error.value.code == "invalid_refresh_token"
