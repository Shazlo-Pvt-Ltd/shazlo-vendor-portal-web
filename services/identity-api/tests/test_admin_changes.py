"""Admin changes that race each other, on real Postgres with one connection per request.

A request's super_admin check runs before it hashes a password or waits for row locks. The
service checks the acting admin again once it holds the locks, so a request that was already on
its way when its admin was deactivated, reset or demoted is refused.
"""

import asyncio
import uuid
from collections.abc import AsyncIterator, Callable
from dataclasses import dataclass
from typing import Any

import httpx
import pytest
from fakeredis import FakeAsyncRedis
from fastapi import FastAPI
from shazlo_security.passwords import PasswordService
from sqlalchemy import event, select, text
from sqlalchemy.ext.asyncio import AsyncEngine

from identity_api.app import create_app
from identity_api.core.security import password_config
from identity_api.core.settings import Settings
from identity_api.db.models import Admin, Role

PASSWORD = "correct horse battery"
TEMPORARY_PASSWORD = "temporary pass phrase"
NEW_PASSWORD = "another long passphrase"


@dataclass(frozen=True)
class SignedIn:
    id: str
    email: str
    headers: dict[str, str]


class World:
    """The API on its own connections, and rows of its own, deleted after the test."""

    def __init__(self, app: FastAPI, http: httpx.AsyncClient, settings: Settings) -> None:
        self.app = app
        self.http = http
        self.domain = f"{uuid.uuid4().hex[:12]}.test"
        self._passwords = PasswordService(password_config(settings))

    @property
    def engine(self) -> AsyncEngine:
        engine: AsyncEngine = self.app.state.engine
        return engine

    async def add(self, name: str, role: str, *, must_change: bool = False) -> str:
        async with self.app.state.sessionmaker() as db:
            admin = Admin(
                email=f"{name}@{self.domain}",
                password_hash=await self._passwords.hash(PASSWORD),
                display_name=name,
                must_change_password=must_change,
                roles=[await db.get_one(Role, role)],
            )
            db.add(admin)
            await db.commit()
            return str(admin.id)

    async def login(self, name: str, password: str = PASSWORD) -> httpx.Response:
        self.http.cookies.clear()
        return await self.http.post(
            "/v1/auth/login", json={"email": f"{name}@{self.domain}", "password": password}
        )

    async def signed_in(self, name: str, role: str = "super_admin") -> SignedIn:
        admin_id = await self.add(name, role)
        response = await self.login(name)
        assert response.status_code == 200, response.text
        token = response.json()["access_token"]
        return SignedIn(admin_id, f"{name}@{self.domain}", {"Authorization": f"Bearer {token}"})

    async def row(self, email: str) -> Admin | None:
        async with self.app.state.sessionmaker() as db:
            admin: Admin | None = await db.scalar(select(Admin).where(Admin.email == email))
            return admin

    async def lock_waits(self, count: int, *tasks: asyncio.Task[Any]) -> None:
        """Returns once `count` connections wait for a row lock."""
        async with self.engine.connect() as connection:
            # Within one transaction, pg_stat_activity keeps the answer of its first read.
            watcher = await connection.execution_options(isolation_level="AUTOCOMMIT")
            for _ in range(200):
                done = [task.result().text for task in tasks if task.done()]
                assert not done, f"answered without waiting for the row locks: {done}"
                waiting = await watcher.scalar(
                    text(
                        "SELECT count(*) FROM pg_stat_activity "
                        "WHERE datname = current_database() AND wait_event_type = 'Lock'"
                    )
                )
                if waiting and waiting >= count:
                    return
                await asyncio.sleep(0.05)
        raise AssertionError(f"fewer than {count} requests waited for a row lock")


@pytest.fixture
async def world(
    settings: Settings, override: Callable[..., Settings], migrated_db: str
) -> AsyncIterator[World]:
    fast = override(
        settings,
        database_url=migrated_db,
        jwt_issuer="https://identity.test",
        argon2_memory_cost_kib=8,
        argon2_time_cost=1,
    )
    redis = FakeAsyncRedis()
    app = create_app(fast, readiness_checks={}, redis=redis)
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="https://identity.test"
    ) as http:
        world = World(app, http, fast)
        try:
            yield world
        finally:
            async with world.engine.begin() as connection:
                await connection.execute(
                    text("DELETE FROM admins WHERE email LIKE :e"), {"e": f"%@{world.domain}"}
                )
            await world.engine.dispose()
            await redis.flushall()
            await redis.aclose()


Request = tuple[str, str, dict[str, Any]]


@pytest.mark.parametrize(
    ("ended_by", "refusal"),
    [("deactivation", (401, "unauthorized")), ("reset", (401, "unauthorized"))]
    + [("demotion", (403, "forbidden"))],
)
@pytest.mark.parametrize("asks", ["reactivate self", "promote", "create", "reset"])
async def test_a_request_waiting_behind_the_change_that_ends_its_admin_is_refused(
    world: World, ended_by: str, refusal: tuple[int, str], asks: str
) -> None:
    alice, bob = await world.signed_in("alice"), await world.signed_in("bob")
    reviewer = await world.add("reviewer", "vendor_reviewer")
    ends: dict[str, Request] = {
        "deactivation": ("PATCH", f"/v1/admins/{bob.id}", {"is_active": False}),
        "reset": (
            "POST",
            f"/v1/admins/{bob.id}/reset-password",
            {"new_password": TEMPORARY_PASSWORD},
        ),
        "demotion": ("PATCH", f"/v1/admins/{bob.id}", {"roles": ["vendor_reviewer"]}),
    }
    requests: dict[str, Request] = {
        "reactivate self": (
            "PATCH",
            f"/v1/admins/{bob.id}",
            {"is_active": True, "roles": ["super_admin"]},
        ),
        "promote": ("PATCH", f"/v1/admins/{reviewer}", {"roles": ["super_admin"]}),
        "create": (
            "POST",
            "/v1/admins",
            {
                "email": f"created@{world.domain}",
                "display_name": "Created",
                "password": NEW_PASSWORD,
                "roles": ["super_admin"],
            },
        ),
        "reset": (
            "POST",
            f"/v1/admins/{reviewer}/reset-password",
            {"new_password": NEW_PASSWORD},
        ),
    }

    def send(admin: SignedIn, request: Request) -> asyncio.Task[httpx.Response]:
        method, path, body = request
        return asyncio.create_task(
            world.http.request(method, path, headers=admin.headers, json=body)
        )

    # Both requests pass the route's check and then queue behind these locks, Alice's first. Only
    # the two super_admins are locked, so both queue for the same row, whatever the random ids.
    async with world.engine.connect() as holder:
        await holder.execute(
            text("SELECT id FROM admins WHERE id IN (:alice, :bob) FOR UPDATE"),
            {"alice": alice.id, "bob": bob.id},
        )
        ending = send(alice, ends[ended_by])
        await world.lock_waits(1, ending)
        queued = send(bob, requests[asks])
        await world.lock_waits(2, ending, queued)
        await holder.rollback()
    ended = await asyncio.wait_for(ending, 10)
    assert ended.is_success, ended.text
    refused = await asyncio.wait_for(queued, 10)
    assert (refused.status_code, refused.json()["error"]["code"]) == refusal

    after = await world.row(bob.email)
    assert after is not None
    assert after.is_active is (ended_by != "deactivation")
    assert [role.name for role in after.roles] == [
        "vendor_reviewer" if ended_by == "demotion" else "super_admin"
    ]
    untouched = await world.row(f"reviewer@{world.domain}")
    assert untouched is not None
    assert [role.name for role in untouched.roles] == ["vendor_reviewer"]
    assert untouched.session_version == 0
    assert await world.row(f"created@{world.domain}") is None


async def test_every_change_takes_its_locks_in_one_statement_ordered_by_id(world: World) -> None:
    """What keeps two changes from waiting for each other. The two tests after this one race
    real requests, but a wrong order deadlocks only with unlucky ids and timing."""
    alice = await world.signed_in("alice")
    target = await world.add("target", "vendor_reviewer")
    body = {
        "email": f"created@{world.domain}",
        "display_name": "Created",
        "password": NEW_PASSWORD,
        "roles": ["vendor_reviewer"],
    }
    changes: list[Request] = [
        ("POST", "/v1/admins", body),
        ("PATCH", f"/v1/admins/{target}", {"roles": ["super_admin"]}),
        ("PATCH", f"/v1/admins/{target}", {"is_active": False}),
        ("POST", f"/v1/admins/{target}/reset-password", {"new_password": TEMPORARY_PASSWORD}),
    ]
    locking: list[str] = []

    def collect(_connection: Any, _cursor: Any, statement: str, *_: Any) -> None:
        if " FOR " in statement.upper().replace("\n", " "):
            locking.append(" ".join(statement.split()))

    event.listen(world.engine.sync_engine, "before_cursor_execute", collect)
    for method, path, json in changes:
        locking.clear()
        response = await world.http.request(method, path, headers=alice.headers, json=json)
        assert response.is_success, response.text
        assert len(locking) == 1, (method, path, locking)
        assert locking[0].endswith("ORDER BY admins.id FOR UPDATE"), (method, path, locking)


async def test_two_super_admins_who_reset_each_other_do_not_deadlock(world: World) -> None:
    """One reset wins, and the other's admin is signed out by it."""
    alice, bob = await world.signed_in("alice"), await world.signed_in("bob")

    async def reset(actor: SignedIn, target: SignedIn) -> int:
        response = await world.http.post(
            f"/v1/admins/{target.id}/reset-password",
            headers=actor.headers,
            json={"new_password": TEMPORARY_PASSWORD},
        )
        return response.status_code

    async with world.engine.connect() as holder:
        await holder.execute(text("SELECT id FROM admins FOR UPDATE"))
        both = [
            asyncio.create_task(reset(alice, bob)),
            asyncio.create_task(reset(bob, alice)),
        ]
        await world.lock_waits(2)
        await holder.rollback()
    assert sorted(await asyncio.wait_for(asyncio.gather(*both), 20)) == [204, 401]


async def test_promotions_and_demotions_at_once_do_not_deadlock(world: World) -> None:
    """The set of super_admins, which every change locks, moves while requests wait for it."""
    alice = await world.signed_in("alice")
    targets = [await world.add(f"target{n}", "vendor_reviewer") for n in range(4)]

    async def set_role(target: str, role: str) -> int:
        response = await world.http.patch(
            f"/v1/admins/{target}", headers=alice.headers, json={"roles": [role]}
        )
        return response.status_code

    for _ in range(3):
        answers = await asyncio.wait_for(
            asyncio.gather(
                *(
                    set_role(target, role)
                    for role in ("super_admin", "vendor_reviewer")
                    for target in targets
                )
            ),
            30,
        )
        assert set(answers) == {200}


async def test_a_reset_during_the_first_password_change_still_forces_a_change(
    world: World, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The admin finishes their first change-password while the reset hashes the new temporary
    password. The reset comes last, so its password must be changed at the next sign-in."""
    alice = await world.signed_in("alice")
    new_admin = await world.add("new", "vendor_reviewer", must_change=True)
    pending = (await world.login("new")).json()
    assert pending["must_change_password"] is True

    passwords: PasswordService = world.app.state.admins._passwords
    hash_password = passwords.hash
    changed: list[int] = []

    async def hash_while_the_admin_changes_it(password: str) -> str:
        if password == TEMPORARY_PASSWORD:
            response = await world.http.post(
                "/v1/auth/change-password",
                headers={"Authorization": f"Bearer {pending['access_token']}"},
                json={"current_password": PASSWORD, "new_password": NEW_PASSWORD},
            )
            changed.append(response.status_code)
        return await hash_password(password)

    monkeypatch.setattr(passwords, "hash", hash_while_the_admin_changes_it)
    reset = await world.http.post(
        f"/v1/admins/{new_admin}/reset-password",
        headers=alice.headers,
        json={"new_password": TEMPORARY_PASSWORD},
    )
    assert (reset.status_code, changed) == (204, [200])

    signed_in = await world.login("new", TEMPORARY_PASSWORD)
    assert signed_in.status_code == 200
    assert signed_in.json()["must_change_password"] is True
    assert (await world.login("new", NEW_PASSWORD)).status_code == 401
