"""What an order's page reads besides the order: its history (from Core's events), its courier
details and what is known about money collected and refunded (all from the record of actions).

Every query names its columns: the admin app's database role has no right on the others.
"""

import uuid
from dataclasses import dataclass
from datetime import datetime
from typing import Any, Literal

from pydantic import BaseModel
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from vendor_api.db.models import OrderStatus, VendorOrderAction, VendorOrderFact


class OrderHistoryEntryOut(BaseModel):
    status: OrderStatus
    at: datetime | None
    reason: str | None


class OrderHistoryOut(BaseModel):
    events: list[OrderHistoryEntryOut]


async def order_history(
    db: AsyncSession, order_id: uuid.UUID, placed_at: datetime
) -> OrderHistoryOut:
    """The statuses Core has reported for the order, in Core's order (its `version`)."""
    facts = await db.execute(
        select(
            VendorOrderFact.version,
            VendorOrderFact.to_status,
            VendorOrderFact.occurred_at,
            VendorOrderFact.reason,
        )
        .where(
            VendorOrderFact.order_id == order_id,
            VendorOrderFact.to_status.is_not(None),
            VendorOrderFact.version.is_not(None),
        )
        # One per version: the one that says when (a re-sent `order.placed` does not).
        .order_by(VendorOrderFact.version, VendorOrderFact.occurred_at.asc().nulls_last())
    )
    entries: dict[int, OrderHistoryEntryOut] = {}
    for version, to_status, occurred_at, reason in facts:
        status = OrderStatus(to_status or "")
        placed = placed_at if status == OrderStatus.PLACED else None
        entries.setdefault(
            version or 0,
            OrderHistoryEntryOut(status=status, at=occurred_at or placed, reason=reason),
        )
    return OrderHistoryOut(events=list(entries.values()))


# --- The record of actions --------------------------------------------------------------------


@dataclass
class _Command:
    id: uuid.UUID
    actor_type: str
    detail: dict[str, Any]
    key: str | None
    requested_at: datetime
    # None while it runs, or when its result could not be written.
    result: str | None = None
    code: str | None = None


async def _commands(db: AsyncSession, order_id: uuid.UUID, *actions: str) -> list[_Command]:
    """What was asked of Core for this order, oldest first, each with how it ended. A result row
    counts only for the kind of actor that asked: the seller's database login writes only
    `vendor` rows (migration 0024), so it cannot settle an admin's command."""
    rows = await db.execute(
        select(
            VendorOrderAction.command_id,
            VendorOrderAction.actor_type,
            VendorOrderAction.result,
            VendorOrderAction.code,
            VendorOrderAction.detail,
            VendorOrderAction.idempotency_key,
            VendorOrderAction.created_at,
        )
        .where(VendorOrderAction.order_id == order_id, VendorOrderAction.action.in_(actions))
        .order_by(VendorOrderAction.id)
    )
    commands: dict[tuple[uuid.UUID, str], _Command] = {}
    for command_id, actor_type, result, code, detail, key, created_at in rows:
        asked = (command_id, actor_type)
        if result == "requested":
            commands[asked] = _Command(command_id, actor_type, detail or {}, key, created_at)
        elif asked in commands:
            commands[asked].result, commands[asked].code = result, code
    return list(commands.values())


async def courier_of(db: AsyncSession, order_id: uuid.UUID) -> tuple[str | None, str | None]:
    """The courier and tracking number Core last took, from a seller's ship or an admin's
    correction. Core's events carry neither."""
    courier: tuple[str | None, str | None] = (None, None)
    for command in await _commands(db, order_id, "ship", "delivery"):
        given = (command.detail.get("courier_name"), command.detail.get("tracking_ref"))
        if command.result == "done" and any(given):
            courier = given
    return courier


@dataclass(frozen=True)
class MoneyCommand:
    """A collected payment or a refund that Core took, or may have."""

    # `accepted` by Core, or `unconfirmed`: it may have been made.
    state: Literal["accepted", "unconfirmed"]
    # None for one recorded before the key was kept (0027): it cannot be sent again.
    key: str | None
    detail: dict[str, Any]
    requested_at: datetime


async def money_commands(
    db: AsyncSession, order_id: uuid.UUID, action: Literal["payment-collected", "refund"]
) -> dict[str, MoneyCommand]:
    """The order's `action`s that were made or may have been, by the key each was sent with. One
    that Core refused, or never received, is not among them."""
    found: dict[str, MoneyCommand] = {}
    for command in await _commands(db, order_id, action):
        if command.actor_type != "admin":
            continue
        # One recorded without its key stands on its own.
        key = command.key or str(command.id)
        known = found.get(key)
        if known is not None and known.state == "accepted":
            continue
        if command.result == "done":
            found[key] = MoneyCommand("accepted", command.key, command.detail, command.requested_at)
        elif command.result in (None, "unconfirmed") or command.code == "idempotency_conflict":
            # A key Core says it knows with another body was taken by it.
            detail = known.detail if known is not None else command.detail
            found[key] = MoneyCommand("unconfirmed", command.key, detail, command.requested_at)
        elif command.result == "refused":
            # Core answers a key it has acted on with that answer again, never with a refusal.
            found.pop(key, None)
    return found


def standing(commands: dict[str, MoneyCommand]) -> MoneyCommand | None:
    """The one that says whether another may be started: an accepted one before an unconfirmed."""
    ordered = sorted(commands.values(), key=lambda command: command.state != "accepted")
    return ordered[0] if ordered else None
