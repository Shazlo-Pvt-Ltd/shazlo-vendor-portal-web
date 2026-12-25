from collections.abc import Callable

import pytest
from sqlalchemy import text
from sqlalchemy.exc import DBAPIError

from identity_api.db.session import (
    POSTGRES_SCHEMES,
    async_url,
    create_engine,
    libpq_url,
    sync_url,
)

REST = "u:p@localhost:5432/identity"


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


def test_the_engine_hides_bound_parameters() -> None:
    assert create_engine("postgresql://" + REST).sync_engine.hide_parameters is True


async def test_a_database_error_never_carries_the_bound_values(migrated_db: str) -> None:
    """The unhandled-error handler logs the error's text, and the values bound to a statement
    are password hashes and emails."""
    engine = create_engine(migrated_db)
    try:
        async with engine.connect() as connection:
            with pytest.raises(DBAPIError) as exc:
                await connection.execute(
                    text("SELECT 1 / (length(CAST(:secret AS text)) * 0)"),
                    {"secret": "$argon2id$hunter2-hash"},
                )
    finally:
        await engine.dispose()
    assert "division by zero" in str(exc.value)
    assert "hunter2" not in str(exc.value)
