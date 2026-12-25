"""What admins and monitoring see of the outbox (ADR 0003, section 4): the events, why one died,
the retry of a dead one, and the counts that say whether delivery is keeping up.

Retrying a `dead` event puts it back to `pending` with its attempts counted from zero; retrying a
`pending` one only brings its next attempt to now. Neither sends anything or jumps the queue: the
worker's claim skips an event while an earlier version of its aggregate is still `pending` or
`sending`, so a retried version never overtakes one that is waiting. (A *later* version may already
have been delivered, since a dead event does not block newer ones; the central app answers
`200 stale` to the old one, which is what keeps it from going back in time.)

Admins read the outbox in four **states**, defined once by `state_condition` (the list's filter and
counts here, and the figures in `admin_summary`): `waiting` has not been tried, `retrying` has been
tried and will be again (a `sending` one counts here), `failed` is `dead`, `delivered` is `sent`.
"""

import uuid
from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any, Literal, cast, get_args

from sqlalchemy import (
    ColumnElement,
    Select,
    String,
    Table,
    Text,
    and_,
    case,
    func,
    insert,
    literal,
    or_,
    select,
    update,
)
from sqlalchemy.dialects.postgresql import UUID
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import defer

from vendor_api.core.errors import ApiError
from vendor_api.db.models import (
    BrandProfile,
    BrandProfileState,
    OutboxAggregate,
    OutboxEvent,
    OutboxEventLog,
    OutboxLogKind,
    OutboxStatus,
    Product,
    ProductRevision,
    Vendor,
)

MAX_PAGE_SIZE = 100

EVENT_NOT_FOUND = ApiError.kind(404, "outbox_event_not_found", "Outbox event not found")


OutboxState = Literal["waiting", "retrying", "failed", "delivered"]
STATES: tuple[OutboxState, ...] = get_args(OutboxState)


def state_condition(state: OutboxState) -> ColumnElement[bool]:
    """Which rows are in `state`. Written as equalities and lists, so an index can answer it."""
    pending = OutboxEvent.status == OutboxStatus.PENDING
    if state == "waiting":
        return and_(pending, OutboxEvent.attempts == 0)
    if state == "retrying":
        return or_(
            and_(pending, OutboxEvent.attempts > 0), OutboxEvent.status == OutboxStatus.SENDING
        )
    if state == "failed":
        return OutboxEvent.status == OutboxStatus.DEAD
    return OutboxEvent.status == OutboxStatus.SENT


def _named(column: ColumnElement[Any]) -> ColumnElement[str]:
    """`column` as text, or NULL when there is nothing to show in it."""
    return func.nullif(func.btrim(column, " \t\r\n"), "")


def _subject() -> ColumnElement[str]:
    """What an event is about, in words: the title or brand name that was sent; for an event that
    carries none (an unpublish), the live one, else the latest; else the vendor's name."""
    live_title = (
        select(ProductRevision.title)
        .join(Product, Product.live_revision_id == ProductRevision.id)
        .where(Product.id == OutboxEvent.aggregate_id)
        .correlate(OutboxEvent)
        .scalar_subquery()
    )
    latest_title = (
        select(ProductRevision.title)
        .where(ProductRevision.product_id == OutboxEvent.aggregate_id)
        .order_by(ProductRevision.version.desc())
        .limit(1)
        .correlate(OutboxEvent)
        .scalar_subquery()
    )
    brand_name = (
        select(BrandProfile.brand_name)
        .where(BrandProfile.vendor_id == OutboxEvent.vendor_id)
        .order_by(
            (BrandProfile.state == BrandProfileState.PUBLISHED).desc(), BrandProfile.version.desc()
        )
        .limit(1)
        .correlate(OutboxEvent)
        .scalar_subquery()
    )
    return func.coalesce(
        case(
            (
                OutboxEvent.aggregate_type == OutboxAggregate.PRODUCT,
                func.coalesce(
                    _named(OutboxEvent.payload["title"].astext), live_title, latest_title
                ),
            ),
            (
                OutboxEvent.aggregate_type == OutboxAggregate.BRAND_PROFILE,
                func.coalesce(_named(OutboxEvent.payload["brand_name"].astext), brand_name),
            ),
        ),
        Vendor.name,
    ).cast(Text)


def _described() -> Select[Any, Any, Any, Any]:
    """Events with the words the admin reads them by, in one statement."""
    last_attempt = (
        select(func.max(OutboxEventLog.created_at))
        .where(
            OutboxEventLog.event_id == OutboxEvent.id,
            OutboxEventLog.kind == OutboxLogKind.ATTEMPT,
        )
        .correlate(OutboxEvent)
        .scalar_subquery()
    )
    return select(OutboxEvent, _subject(), Vendor.name, last_attempt.label("last_attempt_at")).join(
        Vendor, Vendor.id == OutboxEvent.vendor_id
    )


@dataclass(frozen=True)
class OutboxItem:
    event: OutboxEvent
    subject: str
    vendor_name: str
    # When the worker last tried to deliver it; None if it never has.
    last_attempt_at: datetime | None


@dataclass(frozen=True)
class OutboxPage:
    items: list[OutboxItem]  # their events without their payload
    total: int
    limit: int
    offset: int
    counts: dict[str, int]  # "all" and each state, whatever `status` and `state` filter the list


@dataclass(frozen=True)
class OutboxDetail:
    item: OutboxItem
    history: list[OutboxEventLog]  # oldest first


@dataclass(frozen=True)
class OutboxStats:
    pending: int
    sending: int
    dead: int
    # How long the oldest event that is due (pending, its time has come) has been waiting.
    oldest_due_age_seconds: int | None


class OutboxAdminService:
    def __init__(self, clock: Callable[[], datetime] = lambda: datetime.now(UTC)) -> None:
        self._clock = clock

    async def list_events(
        self,
        db: AsyncSession,
        *,
        status: str | None,
        aggregate_type: str | None,
        vendor_id: uuid.UUID | None,
        limit: int,
        offset: int,
        state: OutboxState | None = None,
    ) -> OutboxPage:
        """Newest first; with no status filter the `dead` ones come first (they need a person)."""
        scope = []
        if aggregate_type is not None:
            scope.append(OutboxEvent.aggregate_type == aggregate_type)
        if vendor_id is not None:
            scope.append(OutboxEvent.vendor_id == vendor_id)
        conditions = list(scope)
        if status is not None:
            conditions.append(OutboxEvent.status == status)
        if state is not None:
            conditions.append(state_condition(state))

        counted = (
            await db.execute(
                select(func.count(), *(func.count().filter(state_condition(s)) for s in STATES))
                .select_from(OutboxEvent)
                .where(*scope)
            )
        ).one()
        counts = dict(zip(("all", *STATES), map(int, counted), strict=True))
        if status is None:
            total = counts[state or "all"]
        else:
            found = await db.scalar(
                select(func.count()).select_from(OutboxEvent).where(*conditions)
            )
            total = int(found or 0)

        # The page's ids first, then the names for those rows only.
        dead_first = case((OutboxEvent.status == OutboxStatus.DEAD, 0), else_=1)
        order = (dead_first, OutboxEvent.created_at.desc(), OutboxEvent.id)
        page = (
            select(OutboxEvent.id)
            .where(*conditions)
            .order_by(*order)
            .limit(limit)
            .offset(offset)
            .subquery()
        )
        rows = await db.execute(
            _described()
            .options(defer(OutboxEvent.payload))  # the list never carries bodies
            .join(page, page.c.id == OutboxEvent.id)
            .order_by(*order)
        )
        return OutboxPage([OutboxItem(*row) for row in rows], total, limit, offset, counts)

    async def get_event(self, db: AsyncSession, event_id: uuid.UUID) -> OutboxDetail:
        row = (
            await db.execute(
                _described()
                .where(OutboxEvent.id == event_id)
                .execution_options(populate_existing=True)
            )
        ).one_or_none()
        if row is None:
            raise EVENT_NOT_FOUND
        history = await db.scalars(
            select(OutboxEventLog)
            .where(OutboxEventLog.event_id == event_id)
            .order_by(OutboxEventLog.id)
        )
        return OutboxDetail(OutboxItem(*row), list(history))

    async def retry(self, db: AsyncSession, event_id: uuid.UUID, admin_id: uuid.UUID) -> None:
        """A `dead` event goes back to `pending`, its attempts counted from zero again; a `pending`
        one becomes due now and keeps its attempts, so it still dies after the last one. Either is
        logged with the admin's id. `409 invalid_outbox_status` while it is `sending` or once it is
        `sent`."""
        try:
            event = await db.scalar(
                select(OutboxEvent)
                .where(OutboxEvent.id == event_id)
                .with_for_update()
                .execution_options(populate_existing=True)
            )
            if event is None:
                raise EVENT_NOT_FOUND
            if event.status not in (OutboxStatus.DEAD, OutboxStatus.PENDING):
                raise ApiError(
                    409,
                    "invalid_outbox_status",
                    "This event is being sent right now."
                    if event.status == OutboxStatus.SENDING
                    else "This event was already delivered.",
                )
            if event.status == OutboxStatus.DEAD:
                outcome = "put back by an admin"
                event.status = OutboxStatus.PENDING
                event.attempts = 0
            else:
                outcome = "brought forward by an admin"
            event.next_attempt_at = self._clock()
            db.add(
                OutboxEventLog(
                    event_id=event.id,
                    kind=OutboxLogKind.RETRY,
                    outcome=outcome,
                    actor_id=admin_id,
                )
            )
            await db.flush()
            await db.commit()
        except BaseException:
            await db.rollback()
            raise

    async def retry_dead(self, db: AsyncSession, admin_id: uuid.UUID) -> int:
        """Every `dead` event back to `pending` in one statement, each with its log entry. Two
        admins at once: the second waits for the first's rows and then finds them no longer dead,
        so no event is counted or logged twice."""
        events = cast(Table, OutboxEvent.__table__)
        revived = (
            update(events)
            .where(events.c.status == OutboxStatus.DEAD)
            .values(status=OutboxStatus.PENDING, attempts=0, next_attempt_at=self._clock())
            .returning(events.c.id)
            .cte("revived")
        )
        log = cast(Table, OutboxEventLog.__table__)
        try:
            logged = await db.execute(
                insert(log)
                .from_select(
                    ["event_id", "kind", "outcome", "actor_id"],
                    select(
                        revived.c.id,
                        literal(OutboxLogKind.RETRY.value, String),
                        literal("put back by an admin", String),
                        literal(admin_id, UUID(as_uuid=True)),
                    ),
                )
                .returning(log.c.event_id)
            )
            count = len(logged.all())
            await db.commit()
        except BaseException:
            await db.rollback()
            raise
        return count


async def outbox_stats(db: AsyncSession, now: datetime) -> OutboxStats:
    """The counts for monitoring, in one query."""
    row = (
        await db.execute(
            select(
                func.count().filter(OutboxEvent.status == OutboxStatus.PENDING),
                func.count().filter(OutboxEvent.status == OutboxStatus.SENDING),
                func.count().filter(OutboxEvent.status == OutboxStatus.DEAD),
                func.min(OutboxEvent.next_attempt_at).filter(
                    OutboxEvent.status == OutboxStatus.PENDING, OutboxEvent.next_attempt_at <= now
                ),
            ).where(
                # Only what is not finished: the probe runs every few seconds, and the `sent` rows
                # (kept for 30 days) are by far the most. This stays on the status index.
                OutboxEvent.status.in_(
                    [OutboxStatus.PENDING, OutboxStatus.SENDING, OutboxStatus.DEAD]
                )
            )
        )
    ).one()
    pending, sending, dead, oldest = row
    age = max(0, int((now - oldest).total_seconds())) if oldest is not None else None
    return OutboxStats(int(pending), int(sending), int(dead), age)
