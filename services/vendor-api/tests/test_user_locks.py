"""The flows that lock a user's row: real connections and commits, as the seller app's role. They
exclude each other, but do not wait for a request that only names the user in a row of its own (a
product import does, for as long as it runs)."""

import asyncio
import uuid
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta

import pytest
from fakeredis import FakeAsyncRedis
from fastapi import FastAPI
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncEngine, AsyncSession, create_async_engine
from sqlalchemy.pool import NullPool
from support import NEW_PASSWORD, PASSWORD, SELLER_ROLE, Account, as_role, make_account

from vendor_api.app import create_seller_app
from vendor_api.core.settings import Settings
from vendor_api.db.models import TokenPurpose, Vendor, VendorUser, VendorUserRole
from vendor_api.db.session import async_url
from vendor_api.services import auth_tokens


@dataclass
class Shop:
    app: FastAPI
    engine: AsyncEngine
    owner: Account
    staff: VendorUser
    invited: VendorUser
    unverified: VendorUser

    @asynccontextmanager
    async def session(self) -> AsyncIterator[AsyncSession]:
        async with (
            AsyncSession(self.engine, expire_on_commit=False) as db,
            as_role(db, SELLER_ROLE),
        ):
            yield db

    async def token(self, user: VendorUser, purpose: TokenPurpose) -> str:
        async with self.session() as db:
            token = auth_tokens.issue_token(
                db, user.id, purpose, datetime.now(UTC), timedelta(hours=1)
            )
            await db.commit()
        return token


@pytest.fixture
async def shop(
    migrated_db: str, settings: Settings, override: Callable[..., Settings]
) -> AsyncIterator[Shop]:
    app = create_seller_app(
        override(settings, argon2_memory_cost_kib=8, argon2_time_cost=1),
        readiness_checks={},
        redis=FakeAsyncRedis(),
    )
    engine = create_async_engine(async_url(migrated_db), poolclass=NullPool)
    tag = uuid.uuid4().hex
    hasher = app.state.passwords
    try:
        async with AsyncSession(engine, expire_on_commit=False) as db:
            owner = await make_account(db, hasher, email=f"{tag}@lock.test")

            async def member(name: str, **values: bool | str | None) -> VendorUser:
                email = f"{name}-{tag}@lock.test"
                return (
                    await make_account(
                        db,
                        hasher,
                        email=email,
                        role=VendorUserRole.STAFF,
                        vendor=owner.vendor,
                        **values,  # type: ignore[arg-type]
                    )
                ).user

            staff = await member("staff")
            invited = await member("invited", password=None, status="invited")
            unverified = await member("unverified", verified=False)
        yield Shop(app, engine, owner, staff, invited, unverified)
    finally:
        async with engine.begin() as connection:
            await connection.execute(text("SET LOCAL session_replication_role = replica"))
            users = "(SELECT id FROM vendor_users WHERE email LIKE :e)"
            for statement in (
                f"DELETE FROM auth_tokens WHERE vendor_user_id IN {users}",  # noqa: S608
                "DELETE FROM vendor_users WHERE email LIKE :e",
                "DELETE FROM vendors WHERE email LIKE :e",
            ):
                await connection.execute(text(statement), {"e": f"%{tag}@lock.test"})
        await engine.dispose()


# A flow: the user it locks, and what it does.
Run = Callable[[AsyncSession], Awaitable[object]]


async def flow_of(shop: Shop, name: str) -> tuple[VendorUser, Run]:
    state, vendor = shop.app.state, shop.owner.vendor
    owner, staff = shop.owner.user, shop.staff
    if name == "login":
        return staff, lambda db: state.sessions.login(db, staff.email, PASSWORD)
    if name == "change_password":

        async def change(db: AsyncSession) -> object:
            user = await db.get_one(VendorUser, owner.id)
            mine = await db.get_one(Vendor, vendor.id)
            return await state.sessions.change_password(db, user, mine, PASSWORD, NEW_PASSWORD)

        return owner, change
    if name in ("disable", "enable"):
        disabled = name == "disable"
        return staff, lambda db: state.team.set_disabled(
            db, vendor.id, owner.id, staff.id, disabled=disabled
        )
    if name == "resend_invite":
        return shop.invited, lambda db: state.team.resend_invite(db, vendor, shop.invited.id)
    if name == "forgot_password":
        return staff, lambda db: state.credentials.forgot_password(db, staff.email)
    if name == "resend_verification":
        email = shop.unverified.email
        return shop.unverified, lambda db: state.signup.resend_verification(db, email)
    if name == "verify_email":
        token = await shop.token(shop.unverified, TokenPurpose.VERIFY_EMAIL)
        return shop.unverified, lambda db: state.signup.verify_email(db, token, PASSWORD)
    assert name == "set_password"
    link = await shop.token(staff, TokenPurpose.RESET_PASSWORD)
    return staff, lambda db: state.credentials.set_password(
        db, link, NEW_PASSWORD, before_commit=state.sessions.end_sessions_of_user
    )


FLOWS = [
    "login",
    "change_password",
    "disable",
    "enable",
    "resend_invite",
    "forgot_password",
    "resend_verification",
    "verify_email",
    "set_password",
]


@pytest.mark.parametrize("name", FLOWS)
async def test_a_flow_does_not_wait_for_a_running_import(shop: Shop, name: str) -> None:
    user, run = await flow_of(shop, name)
    async with shop.session() as importing, shop.session() as db:
        # What the foreign key check of a row that names the user takes, held until the commit.
        await importing.execute(
            text("SELECT 1 FROM vendor_users WHERE id = :u FOR KEY SHARE"), {"u": user.id}
        )
        await db.execute(text("SET lock_timeout = '2s'"))
        await run(db)


@pytest.mark.parametrize("name", FLOWS)
async def test_a_flow_waits_for_another_one_of_the_same_user(shop: Shop, name: str) -> None:
    user, run = await flow_of(shop, name)

    async def in_a_session_of_its_own() -> None:
        async with shop.session() as db:
            await run(db)

    waiting = text(
        "SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() "
        "AND wait_event_type = 'Lock' AND query LIKE '%FROM vendor_users%FOR NO KEY UPDATE%'"
    )
    async with shop.engine.connect() as watcher, asyncio.timeout(20):
        async with shop.session() as first:
            await auth_tokens.lock_user(first, user.id)
            second = asyncio.create_task(in_a_session_of_its_own())
            while not await watcher.scalar(waiting):
                assert not second.done()
                await asyncio.sleep(0.05)
                await watcher.rollback()  # the statistics are read once per transaction
            await first.rollback()
        await second
