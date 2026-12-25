"""`seed-dev --work`: a fresh batch of things for an admin to decide, for the browser tests.

Each batch is new, so a test can spend it (approve, send back, retry) and the next run on the
same database still has its own. Dev only, like the rest of seed-dev.
"""

import json
from typing import Any

import pytest
from fakeredis import FakeAsyncRedis
from shazlo_security.passwords import PasswordService
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from support import Api, Identity, make_api
from test_outbox_writer import envelope
from test_seed_catalog import PASSWORD, admin, cheap, hasher, identity  # noqa: F401

from vendor_api import cli
from vendor_api.core.settings import Settings
from vendor_api.db.models import OutboxEvent
from vendor_api.services.central_contract import contract
from vendor_api.services.seed import WorkSeed, seed_review_work


@pytest.fixture
async def batch(session: AsyncSession, hasher: PasswordService) -> WorkSeed:  # noqa: F811
    return await seed_review_work(session, hasher, PASSWORD, "one")


@pytest.fixture
async def api(cheap: Settings, session: AsyncSession, identity: Identity) -> Any:  # noqa: F811
    redis = FakeAsyncRedis()
    async for made in make_api(cheap, session, redis, identity.client):
        yield made
    await redis.aclose()


async def get(api: Api, admin: dict[str, str], path: str) -> Any:  # noqa: F811
    response = await api.http.get(path, headers=admin)
    assert response.status_code == 200, response.text
    return response.json()


async def test_the_batch_can_be_worked_through_by_a_reviewer(
    batch: WorkSeed,
    api: Api,
    admin: dict[str, str],  # noqa: F811
) -> None:
    for review in (batch.product_review_id, batch.brand_review_id):
        detail = await get(api, admin, f"/v1/admin/reviews/{review}")
        assert detail["status"] == "pending"
    response = await api.http.post(
        f"/v1/admin/reviews/{batch.product_review_id}/approve",
        json={"version": 1},
        headers=admin,
    )
    assert response.status_code == 200, response.text

    pending = await get(api, admin, f"/v1/admin/vendors/{batch.pending_vendor.id}")
    assert pending["status"] == "pending"
    proposed = await get(api, admin, f"/v1/admin/vendors/{batch.vendor.id}/commission")
    assert (proposed["state"], proposed["proposed_bps"]) == ("proposed", 1500)
    unset = await get(api, admin, f"/v1/admin/vendors/{batch.unset_vendor.id}/commission")
    assert unset["state"] == "not_set"

    response = await api.http.post(f"/v1/admin/outbox/{batch.failed_event_id}/retry", headers=admin)
    assert response.status_code == 200, response.text


async def test_the_failed_event_is_a_real_one_that_gave_up(
    batch: WorkSeed, session: AsyncSession
) -> None:
    event = await session.scalar(select(OutboxEvent).where(OutboxEvent.id == batch.failed_event_id))
    assert event is not None
    assert event.status == "dead" and event.last_error
    contract().validate(envelope(event))


async def test_every_batch_is_its_own(
    batch: WorkSeed,
    session: AsyncSession,
    hasher: PasswordService,  # noqa: F811
) -> None:
    again = await seed_review_work(session, hasher, PASSWORD, "two")
    assert again.vendor.id != batch.vendor.id
    assert again.vendor.name != batch.vendor.name
    assert again.product_review_id != batch.product_review_id
    assert again.failed_event_id != batch.failed_event_id


@pytest.mark.parametrize("env", ["staging", "production", "prod"])
def test_it_is_refused_outside_development(
    env: str, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setattr(cli, "get_settings", lambda: type("S", (), {"env": env})())

    def never(*_: Any) -> Any:
        raise AssertionError("must not touch the database")

    monkeypatch.setattr(cli, "_seed_work", never)
    assert cli.main(["seed-dev", "--work"]) != 0
    assert "only runs with ENV=dev" in capsys.readouterr().err


def test_the_command_prints_one_line_of_json_and_never_the_password(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    import uuid

    from vendor_api.services.seed import SeededVendor

    vendor = SeededVendor(id=str(uuid.uuid4()), name="Work x")
    made = WorkSeed(vendor, vendor, vendor, "p", "b", "e", "KURTA")

    async def fake(_password: str, _tag: str) -> WorkSeed:
        return made

    monkeypatch.setattr(
        cli,
        "get_settings",
        lambda: type("S", (), {"env": "dev", "password_min_length": 8})(),
    )
    monkeypatch.setattr(cli, "_seed_work", fake)
    assert cli.main(["seed-dev", "--work", "--password", "a-secret-passphrase"]) == 0
    out = capsys.readouterr().out
    assert json.loads(out)["product_review_id"] == "p"
    assert "a-secret-passphrase" not in out
