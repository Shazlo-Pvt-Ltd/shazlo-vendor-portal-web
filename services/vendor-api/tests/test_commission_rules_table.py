"""`commission_rules` (#351, migration 0026): one row the database keeps honest, that the apps only
read, and that `cli set-commission-rules` changes as the owner of the tables."""

from collections.abc import Iterator
from typing import Any

import pytest
from factories import saved_vendor
from sqlalchemy import create_engine, text
from sqlalchemy.exc import DBAPIError, IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from support import ADMIN_ROLE, SELLER_ROLE, WORKER_ROLE, as_role

from vendor_api import cli
from vendor_api.db.session import sync_url
from vendor_api.services.commission import RULES_MISSING, Rules, read_rules


async def refused(session: AsyncSession, statement: str, **values: Any) -> None:
    with pytest.raises(IntegrityError):
        async with session.begin_nested():
            await session.execute(text(statement), values)


async def test_the_migration_seeds_what_the_code_allowed_before(session: AsyncSession) -> None:
    rows = (await session.execute(text("SELECT id, max_bps, step_bps FROM commission_rules"))).all()
    assert rows == [(True, 4000, 1)]
    assert await read_rules(session) == Rules(4000, 1)


@pytest.mark.parametrize(
    "statement",
    [
        # One row only: the key can only be true, and true is taken.
        "INSERT INTO commission_rules (id, max_bps, step_bps) VALUES (false, 3000, 1)",
        "INSERT INTO commission_rules (max_bps, step_bps) VALUES (3000, 1)",
        # Above the publishing contract's 4000, or nothing at all.
        "UPDATE commission_rules SET max_bps = 4001",
        "UPDATE commission_rules SET max_bps = 0",
        "UPDATE commission_rules SET max_bps = NULL",
        # Two, one or no decimals of a percent.
        "UPDATE commission_rules SET step_bps = 5",
        "UPDATE commission_rules SET step_bps = 1000",
        # The highest rate must itself be one that may be entered.
        "UPDATE commission_rules SET max_bps = 3755, step_bps = 10",
        "UPDATE commission_rules SET max_bps = 3750, step_bps = 100",
    ],
)
async def test_the_database_refuses_rules_that_make_no_sense(
    session: AsyncSession, statement: str
) -> None:
    await refused(session, statement)


async def test_a_change_in_sql_is_dated(session: AsyncSession) -> None:
    before = await session.scalar(text("SELECT updated_at FROM commission_rules"))
    await session.execute(text("UPDATE commission_rules SET max_bps = 3000, step_bps = 10"))
    after = await session.scalar(text("SELECT updated_at FROM commission_rules"))
    assert after > before
    assert await read_rules(session) == Rules(3000, 10)


async def test_without_the_row_nothing_guesses_a_rule(session: AsyncSession) -> None:
    await session.execute(text("DELETE FROM commission_rules"))
    with pytest.raises(RuntimeError, match="commission_rules has no row"):
        await read_rules(session)
    assert "alembic upgrade head" in RULES_MISSING


async def test_a_stored_rate_keeps_the_contracts_cap_whatever_the_rules(
    session: AsyncSession,
) -> None:
    """`commissions` keeps its own 0 to 4000 checks (ADR 0003's `commission_bps` maximum): a rate
    put in by SQL above it is refused, so no resync can ever publish one the contract refuses."""
    vendor = await saved_vendor(session)
    insert = "INSERT INTO commissions (vendor_id, state, agreed_bps) VALUES (:v, 'agreed', :rate)"
    async with session.begin_nested():
        await session.execute(text(insert), {"v": vendor.id, "rate": 4000})
    for statement in (
        "UPDATE commissions SET agreed_bps = 4001 WHERE vendor_id = :v",
        "UPDATE commissions SET agreed_bps = 4500 WHERE vendor_id = :v",
        "UPDATE commissions SET agreed_bps = -1 WHERE vendor_id = :v",
        "UPDATE commissions SET state = 'proposed', proposed_bps = 4001 WHERE vendor_id = :v",
    ):
        await refused(session, statement, v=vendor.id)


@pytest.mark.parametrize("role", [SELLER_ROLE, ADMIN_ROLE])
async def test_the_apps_read_the_rules_and_never_change_them(
    session: AsyncSession, role: str
) -> None:
    async with as_role(session, role):
        assert await read_rules(session) == Rules(4000, 1)
        with pytest.raises(DBAPIError, match="permission denied"):
            async with session.begin_nested():
                await session.execute(text("UPDATE commission_rules SET max_bps = 3000"))


async def test_the_worker_cannot_even_read_them(session: AsyncSession) -> None:
    async with as_role(session, WORKER_ROLE):
        with pytest.raises(DBAPIError, match="permission denied"):
            async with session.begin_nested():
                await read_rules(session)


# --- cli set-commission-rules -------------------------------------------------------------------


@pytest.fixture
def owner_db(migrated_db: str, monkeypatch: pytest.MonkeyPatch) -> Iterator[str]:
    """The command commits as the owner, outside any test transaction: put the seeded rules back."""
    monkeypatch.setenv("DATABASE_URL", migrated_db)
    yield migrated_db
    engine = create_engine(sync_url(migrated_db))
    try:
        with engine.begin() as connection:
            connection.execute(text("UPDATE commission_rules SET max_bps = 4000, step_bps = 1"))
    finally:
        engine.dispose()


def stored(url: str) -> tuple[int, int]:
    engine = create_engine(sync_url(url))
    try:
        with engine.connect() as connection:
            row = connection.execute(text("SELECT max_bps, step_bps FROM commission_rules")).one()
            return row.max_bps, row.step_bps
    finally:
        engine.dispose()


@pytest.mark.parametrize(
    ("percent", "decimals", "expected", "said"),
    [
        ("30", "1", (3000, 10), "from 0% to 30%, with up to 1 decimal"),
        ("37.5", "1", (3750, 10), "from 0% to 37.5%, with up to 1 decimal"),
        ("25%", "0", (2500, 100), "from 0% to 25%, in whole numbers"),
        ("40", "2", (4000, 1), "from 0% to 40%, with up to 2 decimals"),
    ],
)
def test_set_commission_rules(
    owner_db: str,
    capsys: pytest.CaptureFixture[str],
    percent: str,
    decimals: str,
    expected: tuple[int, int],
    said: str,
) -> None:
    argv = ["set-commission-rules", "--max-percent", percent, "--decimals", decimals]
    assert cli.main(argv) == 0
    assert stored(owner_db) == expected
    assert f"Commission rates may now be {said}." in capsys.readouterr().out


@pytest.mark.parametrize(
    ("percent", "decimals"),
    [("41", "2"), ("0", "2"), ("-5", "2"), ("12.555", "2"), ("37.5", "0"), ("forty", "2")],
)
def test_set_commission_rules_refuses_rules_that_cannot_be(
    owner_db: str, capsys: pytest.CaptureFixture[str], percent: str, decimals: str
) -> None:
    assert cli.main(["set-commission-rules", "--max-percent", percent, "--decimals", decimals]) == 1
    assert "set-commission-rules failed" in capsys.readouterr().err
    assert stored(owner_db) == (4000, 1)
