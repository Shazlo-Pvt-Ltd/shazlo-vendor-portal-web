"""Asks Core to change an order and records who asked (ADR 0008; design 5.5, 6 and 8.2).

vendor-api never writes the order: the copy changes when Core's event arrives
(`order_events.py`). The caller has already found the order, scoped to the seller where one asks.

The `requested` record is committed before Core is asked, so who tried is kept whatever happens
next, and no database transaction is open while we wait for Core.
"""

import contextlib
import logging
import uuid
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any, Literal

from pydantic import BaseModel, StrictInt, ValidationError
from sqlalchemy.ext.asyncio import AsyncSession

from vendor_api.db.models import OrderStatus, PaymentStatus, VendorOrderAction
from vendor_api.services.core_client import NOT_SENT, UNCONFIRMED, CoreClient, CoreError

logger = logging.getLogger(__name__)


class OrderState(BaseModel):
    """The order as Core reported it in answer to a command."""

    id: uuid.UUID
    status: OrderStatus
    payment_status: PaymentStatus
    version: int


class _Answer(BaseModel):
    """Core's "order state" (design 8.2), with the names `order.placed` uses. Core has not
    published the shape; anything else is reported as unconfirmed."""

    order_id: uuid.UUID
    status: OrderStatus
    payment_status: PaymentStatus
    version: StrictInt


def _unconfirmed() -> CoreError:
    return CoreError(503, "service_unavailable", UNCONFIRMED, maybe_applied=True)


def order_state(order_id: uuid.UUID, answer: dict[str, Any]) -> OrderState:
    try:
        read = _Answer.model_validate(answer)
    except ValidationError:
        read = None
    if read is None or read.order_id != order_id:
        logger.error("Core's order answer could not be read", extra={"alert": True})
        raise _unconfirmed()
    return OrderState(
        id=order_id,
        status=read.status,
        payment_status=read.payment_status,
        version=read.version,
    )


def refund_state(order_id: uuid.UUID, answer: dict[str, Any]) -> OrderState | None:
    """A refund is only accepted (`202`): Core need not say what the order is now, and may answer
    with any object. Only one with every field of an order's state is read as it, so a refund's
    own `status` does not report an accepted refund as a failure."""
    if not _Answer.model_fields.keys() <= answer.keys():
        return None
    return order_state(order_id, answer)


@dataclass(frozen=True)
class Actor:
    type: Literal["vendor", "admin"]
    id: uuid.UUID

    @property
    def header(self) -> str:
        return f"{self.type}_user:{self.id}"


async def ask_core[T](
    db: AsyncSession,
    core: CoreClient | None,
    *,
    order_id: uuid.UUID,
    vendor_id: uuid.UUID,
    actor: Actor,
    action: str,
    read: Callable[[uuid.UUID, dict[str, Any]], T],
    detail: dict[str, Any] | None = None,
    seller: bool = False,
    idempotency_key: str | None = None,
) -> T:
    """Sends `POST /internal/v1/orders/{id}/{action}` with `detail` (and the vendor, for a
    seller). Raises `CoreError`, which says whether the change may have been made."""
    if core is None:
        logger.error("an order action was asked for, but CORE_API_URL is not set")
        raise CoreError(503, "service_unavailable", NOT_SENT)
    command_id = uuid.uuid4()

    def record(result: str, **values: Any) -> VendorOrderAction:
        return VendorOrderAction(
            command_id=command_id,
            order_id=order_id,
            vendor_id=vendor_id,
            action=action,
            actor_type=actor.type,
            actor_id=actor.id,
            result=result,
            idempotency_key=idempotency_key,
            **values,
        )

    async def finish(result: str, code: str | None = None) -> None:
        try:
            db.add(record(result, code=code))
            await db.commit()
        except Exception as error:
            # Core has answered: the caller must hear that, and the request is on record. Any
            # failure: an unreachable database raises `OSError`, not an `SQLAlchemyError`.
            # The log names the command by our own id (its `requested` row has the order),
            # never by the id in the caller's URL.
            logger.error(
                "an order action's result was not recorded",
                extra={
                    "command_id": str(command_id),
                    "result": result,
                    "reason": type(error).__name__,
                    "alert": True,
                },
            )
            with contextlib.suppress(Exception):
                await db.rollback()

    db.add(record("requested", detail=detail or None))
    await db.commit()
    body = dict(detail or {})
    if seller:
        body["vendor_id"] = str(vendor_id)
    try:
        answer = await core.command(
            "POST",
            f"/internal/v1/orders/{order_id}/{action}",
            body,
            actor=actor.header,
            idempotency_key=idempotency_key,
        )
        state = read(order_id, answer)
    except CoreError as error:
        if error.maybe_applied:
            await finish("unconfirmed", error.code)
        elif error.code == "service_unavailable":
            await finish("not_sent", error.code)
        else:
            await finish("refused", error.code)
        raise
    await finish("done")
    return state
