"""The admins' summary reads only through indexes (#335).

The summary is polled every 60 s by each open Home page, so none of its queries may scan a whole
table. The tables here are tiny, where Postgres prefers a sequential scan whatever indexes exist,
so the plans are taken with sequential scans switched off: a query that still needs one has no
index it can use.
"""

from datetime import UTC, datetime
from typing import Any

import pytest
from sqlalchemy import event, text
from sqlalchemy.engine import Connection
from sqlalchemy.ext.asyncio import AsyncSession

from vendor_api.services.admin_summary import AdminSummaryService

NOW = datetime(2026, 11, 12, 4, 30, tzinfo=UTC)
# The table behind each column the summary filters or sorts on, and the index added for it.
INDEXED = {
    "reviews": "ix_reviews_decided_at",
    "vendor_status_events": "ix_vendor_status_events_created_at",
    "vendor_change_events": "ix_vendor_change_events_subject_created_at",
    "outbox_events": "ix_outbox_events_sent_at",
}


def _scans(plan: dict[str, Any], found: list[tuple[str, str, str | None]]) -> None:
    """(table, node type, index) of every scan in a JSON plan. A bitmap heap scan names its table
    but not its index; the bitmap index scan below it names the index, not the table."""
    if "Relation Name" in plan:
        found.append((plan["Relation Name"], plan["Node Type"], plan.get("Index Name")))
    if plan["Node Type"] == "Bitmap Index Scan":
        found.append(("", plan["Node Type"], plan["Index Name"]))
    for child in plan.get("Plans", []):
        _scans(child, found)


async def _summary_scans(
    session: AsyncSession, hide: tuple[str, ...] = ()
) -> list[tuple[str, str, str | None]]:
    """Runs the summary, then `EXPLAIN`s each query it sent, with sequential scans off and the
    indexes in `hide` dropped (the test's transaction is rolled back, so they come back)."""
    sent: list[tuple[str, Any]] = []

    def record(conn: Connection, cursor: Any, statement: str, parameters: Any, *_: Any) -> None:
        sent.append((statement, parameters))

    connection = await session.connection()
    event.listen(connection.sync_connection, "before_cursor_execute", record)
    try:
        await AdminSummaryService(clock=lambda: NOW).summary(session)
    finally:
        event.remove(connection.sync_connection, "before_cursor_execute", record)

    await session.execute(text("SET LOCAL enable_seqscan = off"))
    for name in hide:
        await session.execute(text(f"DROP INDEX {name}"))
    found: list[tuple[str, str, str | None]] = []
    for statement, parameters in sent:
        explained = await connection.exec_driver_sql(
            f"EXPLAIN (FORMAT JSON) {statement}", parameters
        )
        _scans(explained.scalar_one()[0]["Plan"], found)
    return found


# On empty tables Postgres has no statistics and may pick an older index that also fits: one on
# `status`, or `(vendor_id, id)` reached through a join from `vendors` (seen on CI for
# vendor_status_events). On real history either reads every decided review or every event. Hiding
# them shows the new index is one the query can use; with rows, its selectivity (today's decisions,
# the latest five) wins. The other summary queries keep the indexes they need.
HIDE = {
    "reviews": ("ix_reviews_status_submitted_at", "ix_reviews_vendor_id_status"),
    "vendor_status_events": ("ix_vendor_status_events_vendor_id_id",),
    "vendor_change_events": ("ix_vendor_change_events_vendor_id_id",),
}


@pytest.mark.parametrize(("table", "index"), sorted(INDEXED.items()))
async def test_the_summary_reads_each_table_through_the_new_index(
    session: AsyncSession, table: str, index: str
) -> None:
    scans = await _summary_scans(session, HIDE.get(table, ()))
    assert any(name == table for name, _, _ in scans), f"no query of the summary reads {table}"
    assert (table, "Seq Scan", None) not in scans
    assert index in {used for _, _, used in scans}
