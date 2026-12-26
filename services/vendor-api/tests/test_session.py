import logging
from collections.abc import Callable

import pytest
from sqlalchemy import text
from sqlalchemy.exc import DBAPIError, PendingRollbackError

from vendor_api.core.logging import JsonFormatter
from vendor_api.db.models import Vendor
from vendor_api.db.session import (
    POSTGRES_SCHEMES,
    async_url,
    create_engine,
    create_sessionmaker,
    libpq_url,
    sync_url,
)

REST = "u:p@localhost:5432/vendor"


@pytest.mark.parametrize("scheme", POSTGRES_SCHEMES)
def test_each_consumer_gets_its_own_driver(scheme: str) -> None:
    url = scheme + REST
    assert async_url(url) == "postgresql+asyncpg://" + REST
    assert sync_url(url) == "postgresql+psycopg://" + REST
    assert libpq_url(url) == "postgresql://" + REST


@pytest.mark.parametrize("convert", [async_url, sync_url, libpq_url])
def test_non_postgres_urls_are_rejected(convert: Callable[[str], str]) -> None:
    with pytest.raises(ValueError, match="postgresql"):
        convert("mysql://" + REST)


def test_the_apps_engine_keeps_query_parameters_out_of_its_errors() -> None:
    assert create_engine("postgresql://" + REST).sync_engine.hide_parameters is True


async def test_a_failed_statement_does_not_repeat_what_was_sent(migrated_db: str) -> None:
    # A database error's text is what reaches the logs. The parameters are password hashes,
    # emails and phone numbers; the statement, with its placeholders, is enough to debug.
    engine = create_engine(migrated_db)
    try:
        async with engine.connect() as connection:
            with pytest.raises(DBAPIError) as caught:
                await connection.execute(
                    text("SELECT CAST(:hash AS text), 1 / 0"), {"hash": "$argon2id$secret-hash"}
                )
    finally:
        await engine.dispose()
    assert "division by zero" in str(caught.value)
    assert "secret-hash" not in str(caught.value)


async def test_a_value_the_driver_cannot_encode_is_not_logged(migrated_db: str) -> None:
    # asyncpg raises its DataError from its codec's own ValueError, and both quote the value.
    value = "not-a-uuid-but-private"  # not in the call: the traceback shows that line
    engine = create_engine(migrated_db)
    try:
        async with engine.connect() as connection:
            with pytest.raises(DBAPIError) as caught:
                await connection.exec_driver_sql("SELECT $1::uuid", (value,))
    finally:
        await engine.dispose()
    record = logging.makeLogRecord({"exc_info": (DBAPIError, caught.value, None)})
    logged = JsonFormatter().format(record)
    assert value in str(caught.value)
    assert "ValueError: message withheld" in logged
    assert "sqlstate=22" in logged
    assert value not in logged


async def test_a_session_used_after_a_failed_flush_does_not_log_the_value(migrated_db: str) -> None:
    # SQLAlchemy quotes the flush's error in a new one that has no cause and no context.
    value = "not-a-price-but-private"
    vendor = Vendor(name="A", slug="a", email="a@example.test", phone="1", contact_name="A")
    vendor.price_min_paise = value  # type: ignore[assignment]
    engine = create_engine(migrated_db)
    try:
        async with create_sessionmaker(engine)() as session:
            session.add(vendor)
            with pytest.raises(DBAPIError):
                await session.flush()
            with pytest.raises(PendingRollbackError) as caught:
                await session.execute(text("SELECT 1"))
    finally:
        await engine.dispose()
    record = logging.makeLogRecord({"exc_info": (PendingRollbackError, caught.value, None)})
    logged = JsonFormatter().format(record)
    assert value in str(caught.value)
    assert "PendingRollbackError: [no details] message withheld" in logged
    assert value not in logged
