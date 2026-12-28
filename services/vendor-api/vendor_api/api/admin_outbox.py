"""The outbox for admins: what is stuck, why, and a way to retry it (ADR 0003, section 4).

Part of the admin group (`/v1/admin/*`, identity-api tokens only, role `vendor_reviewer` or
`super_admin`, enforced once by the router-level dependency). The admin who retries is always the
token's `sub`. Nothing here holds a signature or a secret: the outbox stores event bodies (the
contract's payloads, which carry neither) and a short reason for each failure.
"""

import uuid
from datetime import UTC, datetime
from typing import Annotated, Any, Literal, cast

from fastapi import APIRouter, Depends, Query, Request, Response
from pydantic import BaseModel, ConfigDict, JsonValue
from sqlalchemy.ext.asyncio import AsyncSession

from vendor_api.api.admin import Reviewer, reviewer_dependency
from vendor_api.api.common import no_store
from vendor_api.db.models import OutboxEventLog
from vendor_api.db.session import get_session
from vendor_api.services.outbox_admin import (
    MAX_PAGE_SIZE,
    OutboxAdminService,
    OutboxDetail,
    OutboxItem,
    OutboxState,
    outbox_stats,
)

router = APIRouter(
    prefix="/admin/outbox", tags=["admin-outbox"], dependencies=[Depends(reviewer_dependency)]
)

Db = Annotated[AsyncSession, Depends(get_session)]


def get_outbox_admin(request: Request) -> OutboxAdminService:
    return cast(OutboxAdminService, request.app.state.outbox_admin)


Outbox = Annotated[OutboxAdminService, Depends(get_outbox_admin)]


class OutboxEventOut(BaseModel):
    id: uuid.UUID  # the event_id the central app de-duplicates on
    vendor_id: uuid.UUID
    aggregate_type: str
    aggregate_id: uuid.UUID
    event_type: str
    version: int
    status: str
    attempts: int
    next_attempt_at: datetime
    locked_at: datetime | None
    # Why the last attempt failed: a short reason (at most 1000 characters), never a response.
    last_error: str | None
    created_at: datetime
    sent_at: datetime | None
    # What it is about (a product title or a brand name) and whose it is; never empty.
    subject: str
    vendor_name: str
    # When the worker last tried to deliver it; null if it never has.
    last_attempt_at: datetime | None


_EVENT: dict[str, JsonValue] = {
    "id": "d2c8a7b1-3e5f-4092-8b4c-6f9e1d8b2c35",
    "vendor_id": "3f0c8a52-6b0e-4a8b-9c1d-2a7d5e9b1c10",
    "aggregate_type": "product",
    "aggregate_id": "9b1c2d3e-4f50-4a61-8b72-c3d4e5f60718",
    "event_type": "product.published",
    "version": 2,
    "status": "dead",
    "attempts": 8,
    "next_attempt_at": "2026-11-10T09:30:00Z",
    "locked_at": None,
    "last_error": "HTTP 503 (after 8 attempts)",
    "created_at": "2026-11-08T09:00:00Z",
    "sent_at": None,
    "subject": "Block-print cotton kurta",
    "vendor_name": "Jaipur Prints",
    "last_attempt_at": "2026-11-10T09:29:00Z",
}


class OutboxCountsOut(BaseModel):
    all: int
    waiting: int
    retrying: int
    failed: int
    delivered: int


class RetryDeadOut(BaseModel):
    model_config = ConfigDict(json_schema_extra={"examples": [{"retried": 2}]})

    retried: int


class OutboxPageOut(BaseModel):
    model_config = ConfigDict(
        json_schema_extra={
            "examples": [
                {
                    "items": [_EVENT],
                    "total": 1,
                    "limit": 25,
                    "offset": 0,
                    "counts": {
                        "all": 1,
                        "waiting": 0,
                        "retrying": 0,
                        "failed": 1,
                        "delivered": 0,
                    },
                }
            ]
        }
    )

    items: list[OutboxEventOut]
    total: int
    limit: int
    offset: int
    # Over the whole outbox (only `aggregate_type` and `vendor_id` narrow them).
    counts: OutboxCountsOut


class LogEntryOut(BaseModel):
    created_at: datetime
    kind: Literal["attempt", "retry"]
    outcome: str
    # The admin who asked for a retry (an identity-api id); empty for an attempt.
    actor_id: uuid.UUID | None


class OutboxEventDetailOut(OutboxEventOut):
    model_config = ConfigDict(
        json_schema_extra={
            "examples": [
                {
                    **_EVENT,
                    "payload": {"sku": "KURTA-001", "title": "Block-print cotton kurta"},
                    "history": [
                        {
                            "created_at": "2026-11-10T09:29:00Z",
                            "kind": "attempt",
                            "outcome": "failed for good: HTTP 503 (after 8 attempts)",
                            "actor_id": None,
                        },
                        {
                            "created_at": "2026-11-11T08:00:00Z",
                            "kind": "retry",
                            "outcome": "put back by an admin",
                            "actor_id": "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
                        },
                    ],
                }
            ]
        }
    )

    # The event body, as it was sent.
    payload: dict[str, Any]
    # What happened to it, oldest first.
    history: list[LogEntryOut]


class OutboxStatsOut(BaseModel):
    model_config = ConfigDict(
        json_schema_extra={
            "examples": [{"pending": 3, "sending": 0, "dead": 1, "oldest_due_age_seconds": 42}]
        }
    )

    pending: int
    sending: int
    dead: int
    oldest_due_age_seconds: int | None


def event_out(item: OutboxItem) -> OutboxEventOut:
    event = item.event
    return OutboxEventOut(
        id=event.id,
        vendor_id=event.vendor_id,
        aggregate_type=event.aggregate_type,
        aggregate_id=event.aggregate_id,
        event_type=event.event_type,
        version=event.version,
        status=event.status,
        attempts=event.attempts,
        next_attempt_at=event.next_attempt_at,
        locked_at=event.locked_at,
        last_error=event.last_error,
        created_at=event.created_at,
        sent_at=event.sent_at,
        subject=item.subject,
        vendor_name=item.vendor_name,
        last_attempt_at=item.last_attempt_at,
    )


def _log(entry: OutboxEventLog) -> LogEntryOut:
    return LogEntryOut(
        created_at=entry.created_at,
        kind=cast(Literal["attempt", "retry"], entry.kind),
        outcome=entry.outcome,
        actor_id=entry.actor_id,
    )


def detail_out(detail: OutboxDetail) -> OutboxEventDetailOut:
    return OutboxEventDetailOut(
        **event_out(detail.item).model_dump(),
        payload=detail.item.event.payload,
        history=[_log(entry) for entry in detail.history],
    )


@router.get("")
async def list_outbox(
    response: Response,
    db: Db,
    outbox: Outbox,
    status: Annotated[
        Literal["pending", "sending", "sent", "dead"] | None,
        Query(description="Only events in this status"),
    ] = None,
    aggregate_type: Annotated[
        Literal["brand_profile", "product", "vendor", "commission"] | None, Query()
    ] = None,
    vendor_id: Annotated[uuid.UUID | None, Query()] = None,
    state: Annotated[
        OutboxState | None,
        Query(
            description="waiting (not tried), retrying (tried, or being sent), failed (dead) or "
            "delivered (sent); with `status`, both apply"
        ),
    ] = None,
    limit: Annotated[int, Query(ge=1, le=MAX_PAGE_SIZE)] = 25,
    offset: Annotated[int, Query(ge=0, le=100_000)] = 0,
) -> OutboxPageOut:
    """Outbox events, paged, without their bodies. Newest first; with no `status` filter the
    `dead` ones come first, since they need a person."""
    no_store(response)
    page = await outbox.list_events(
        db,
        status=status,
        state=state,
        aggregate_type=aggregate_type,
        vendor_id=vendor_id,
        limit=limit,
        offset=offset,
    )
    return OutboxPageOut(
        items=[event_out(e) for e in page.items],
        total=page.total,
        limit=page.limit,
        offset=page.offset,
        counts=OutboxCountsOut(**page.counts),
    )


@router.get("/stats")
async def get_stats(response: Response, db: Db) -> OutboxStatsOut:
    """How many events are `pending`, `sending` and `dead`, and how long the oldest due one has
    waited (also on `/ready`, for monitoring).

    No screen calls this (the outbox list carries its own `counts`): it is for operators and
    monitoring holding an admin token (docs/runbooks/central-publishing.md)."""
    no_store(response)
    stats = await outbox_stats(db, datetime.now(UTC))
    return OutboxStatsOut(
        pending=stats.pending,
        sending=stats.sending,
        dead=stats.dead,
        oldest_due_age_seconds=stats.oldest_due_age_seconds,
    )


# Declared before the `/{event_id}` routes, so `retry-dead` is never read as an id.
@router.post("/retry-dead")
async def retry_dead(response: Response, db: Db, outbox: Outbox, admin: Reviewer) -> RetryDeadOut:
    """Puts every `dead` event back to `pending` in one transaction, as the single retry does, and
    says how many. The worker sends them in its turn."""
    no_store(response)
    return RetryDeadOut(retried=await outbox.retry_dead(db, admin.id))


@router.get("/{event_id}")
async def get_event(
    event_id: uuid.UUID, response: Response, db: Db, outbox: Outbox
) -> OutboxEventDetailOut:
    """One event with its body and what happened to it."""
    no_store(response)
    return detail_out(await outbox.get_event(db, event_id))


@router.post("/{event_id}/retry")
async def retry_event(
    event_id: uuid.UUID, response: Response, db: Db, outbox: Outbox, admin: Reviewer
) -> OutboxEventDetailOut:
    """A `dead` event goes back to `pending` with its attempts counted from zero; a `pending` one
    becomes due now and keeps its attempts. The log records the admin. The worker sends it in its
    turn: it never overtakes an earlier version of the same aggregate that is still waiting.
    `409 invalid_outbox_status` while it is `sending` or once it is `sent`."""
    no_store(response)
    await outbox.retry(db, event_id, admin.id)
    return detail_out(await outbox.get_event(db, event_id))
