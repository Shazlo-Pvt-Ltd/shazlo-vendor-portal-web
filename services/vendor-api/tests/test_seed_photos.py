"""`seed-dev --photos EMAIL`: `ready` assets for one seller, for the portal's browser tests.

vendor-api asks Cloudinary itself when an upload is registered, and the tests have no account, so
they intercept the upload calls in the browser and hand back these real assets. Dev only.
"""

import json
from typing import Any

import pytest
from shazlo_security.passwords import PasswordService
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from test_seed_catalog import PASSWORD, cheap, hasher  # noqa: F401

from vendor_api import cli
from vendor_api.db.models import Asset, AssetKind, AssetStatus, VendorUser
from vendor_api.services.seed import SeedError, seed_demo_vendor, seed_photos

EMAIL = "owner@demo-brand.test"


@pytest.fixture
async def owner(session: AsyncSession, hasher: PasswordService) -> VendorUser:  # noqa: F811
    assert await seed_demo_vendor(session, hasher, PASSWORD)
    return (await session.scalars(select(VendorUser).where(VendorUser.email == EMAIL))).one()


async def test_it_makes_ready_assets_of_the_sellers_own_brand(
    session: AsyncSession, owner: VendorUser
) -> None:
    made = await seed_photos(session, EMAIL.upper(), "one")

    rows = (await session.scalars(select(Asset))).all()
    assert {str(row.id) for row in rows} == {photo.id for photo in made}
    assert {row.vendor_id for row in rows} == {owner.vendor_id}
    assert {row.status for row in rows} == {AssetStatus.READY}
    kinds = [photo.kind for photo in made]
    assert kinds.count(AssetKind.PRODUCT_IMAGE) >= 8
    assert set(kinds) == set(AssetKind)


async def test_every_run_makes_new_ones(session: AsyncSession, owner: VendorUser) -> None:
    first = await seed_photos(session, EMAIL, "one")
    second = await seed_photos(session, EMAIL, "two")
    assert not {photo.id for photo in first} & {photo.id for photo in second}


async def test_an_unknown_seller_is_refused(session: AsyncSession, owner: VendorUser) -> None:
    with pytest.raises(SeedError, match="no seller"):
        await seed_photos(session, "nobody@nowhere.test", "one")


@pytest.mark.parametrize("env", ["staging", "production", "prod"])
def test_it_is_refused_outside_development(
    env: str, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setattr(cli, "get_settings", lambda: type("S", (), {"env": env})())

    def never(*_: Any) -> Any:
        raise AssertionError("must not touch the database")

    monkeypatch.setattr(cli, "_seed_photos", never)
    assert cli.main(["seed-dev", "--photos", EMAIL]) != 0
    assert "only runs with ENV=dev" in capsys.readouterr().err


def test_the_command_prints_one_line_of_json(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    async def fake(_email: str, _tag: str) -> list[Any]:
        return []

    monkeypatch.setattr(
        cli,
        "get_settings",
        lambda: type("S", (), {"env": "dev", "password_min_length": 8})(),
    )
    monkeypatch.setattr(cli, "_seed_photos", fake)
    assert cli.main(["seed-dev", "--photos", EMAIL]) == 0
    assert json.loads(capsys.readouterr().out) == {"photos": []}
