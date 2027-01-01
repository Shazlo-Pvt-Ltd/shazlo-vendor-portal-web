"""The seller's orders (`/v1/vendor/orders`, design 5.5): read from the copy, changed only by
asking Core. Owners and staff alike. Another vendor's order is the same 404 as no order.
"""

import uuid
from datetime import datetime
from typing import Annotated

from fastapi import APIRouter, Depends, Query, Request, Response
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import func, select

from vendor_api.api.common import Db, no_store
from vendor_api.api.deps import Scope, VendorScope, limit_order_writes
from vendor_api.core.errors import ApiError
from vendor_api.core.validation import MultilineText, Trimmed, VisibleText
from vendor_api.db.models import (
    OrderStatus,
    PaymentMethod,
    PaymentStatus,
    VendorOrder,
    VendorOrderFact,
    VendorOrderItem,
)
from vendor_api.db.scoped import scoped_select
from vendor_api.services.order_actions import Actor, OrderState, ask_core, order_state

router = APIRouter(prefix="/vendor/orders", tags=["orders"])

ORDER_NOT_FOUND = ApiError.kind(404, "not_found", "This order was not found.")

# The statuses an order can only reach by being confirmed. A cancelled or refunded order may
# never have been, and has nothing left to deliver.
PHONE_SHOWN = frozenset(
    {
        OrderStatus.CONFIRMED,
        OrderStatus.SHIPPED,
        OrderStatus.DELIVERED,
        OrderStatus.RETURN_REQUESTED,
        OrderStatus.RETURNED,
    }
)

WRITE = [Depends(limit_order_writes)]


class CancelOrderRequest(BaseModel):
    model_config = ConfigDict(
        extra="forbid", json_schema_extra={"examples": [{"reason": "This size is out of stock."}]}
    )

    reason: Annotated[MultilineText, Trimmed] = Field(min_length=1, max_length=1000)


class ShipOrderRequest(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        json_schema_extra={
            "examples": [{"courier_name": "Delhivery", "tracking_ref": "AB123456"}, {}]
        },
    )

    courier_name: Annotated[VisibleText, Trimmed] | None = Field(
        default=None, min_length=1, max_length=100
    )
    tracking_ref: Annotated[VisibleText, Trimmed] | None = Field(
        default=None, min_length=1, max_length=100
    )


class OrderSummaryOut(BaseModel):
    id: uuid.UUID
    number: str
    status: OrderStatus
    payment_method: PaymentMethod
    payment_status: PaymentStatus
    total_paise: int
    vendor_net_paise: int
    placed_at: datetime
    confirmation_due_at: datetime | None


class OrderPageOut(BaseModel):
    items: list[OrderSummaryOut]
    total: int
    limit: int
    offset: int
    # The soonest confirm-by time of all the seller's `placed` orders, whatever the page shows.
    next_confirmation_due_at: datetime | None


class OrderItemOut(BaseModel):
    product_id: uuid.UUID
    variant_id: uuid.UUID
    title: str
    size: str | None
    color: str | None
    image_url: str | None
    unit_price_paise: int
    quantity: int


class OrderAddressOut(BaseModel):
    line1: str
    line2: str | None = None
    landmark: str | None = None
    city: str
    state: str | None = None
    pincode: str | None = None


class OrderDetailOut(OrderSummaryOut):
    subtotal_paise: int
    delivery_fee_paise: int
    commission_bps: int
    commission_paise: int
    items: list[OrderItemOut]
    # Null once the customer's account is deleted.
    customer_name: str | None
    # Null until the order is confirmed, and after it is cancelled or refunded.
    customer_phone: str | None
    address: OrderAddressOut | None
    confirmed_at: datetime | None
    shipped_at: datetime | None
    delivered_at: datetime | None
    cancelled_at: datetime | None
    cancel_reason: str | None
    version: int


class OrderHistoryEntryOut(BaseModel):
    status: OrderStatus
    at: datetime | None
    reason: str | None


class OrderHistoryOut(BaseModel):
    events: list[OrderHistoryEntryOut]


async def _own_order(db: Db, scope: VendorScope, order_id: uuid.UUID) -> VendorOrder:
    order: VendorOrder | None = await db.scalar(
        scoped_select(VendorOrder, scope.vendor_id)
        .where(VendorOrder.order_id == order_id)
        .execution_options(populate_existing=True)
    )
    if order is None:
        raise ORDER_NOT_FOUND
    return order


def _summary(order: VendorOrder) -> OrderSummaryOut:
    return OrderSummaryOut(
        id=order.order_id,
        number=order.number,
        status=OrderStatus(order.status),
        payment_method=PaymentMethod(order.payment_method),
        payment_status=PaymentStatus(order.payment_status),
        total_paise=order.total_paise,
        vendor_net_paise=order.vendor_net_paise,
        placed_at=order.placed_at,
        confirmation_due_at=order.confirmation_due_at,
    )


@router.get("")
async def list_orders(
    response: Response,
    db: Db,
    scope: Scope,
    status: OrderStatus | None = None,
    limit: Annotated[int, Query(ge=1, le=100)] = 25,
    offset: Annotated[int, Query(ge=0, le=100_000)] = 0,
) -> OrderPageOut:
    """The vendor's orders, newest first."""
    no_store(response)
    query = scoped_select(VendorOrder, scope.vendor_id)
    if status is not None:
        query = query.where(VendorOrder.status == status)
    total = await db.scalar(select(func.count()).select_from(query.subquery()))
    orders = await db.scalars(
        query.order_by(VendorOrder.placed_at.desc(), VendorOrder.order_id)
        .limit(limit)
        .offset(offset)
        .execution_options(populate_existing=True)
    )
    waiting = scoped_select(VendorOrder, scope.vendor_id).where(
        VendorOrder.status == OrderStatus.PLACED
    )
    return OrderPageOut(
        items=[_summary(o) for o in orders],
        total=total or 0,
        limit=limit,
        offset=offset,
        next_confirmation_due_at=await db.scalar(
            select(func.min(waiting.subquery().c.confirmation_due_at))
        ),
    )


@router.get("/{order_id}")
async def get_order(
    order_id: uuid.UUID, response: Response, db: Db, scope: Scope
) -> OrderDetailOut:
    no_store(response)
    order = await _own_order(db, scope, order_id)
    items = await db.scalars(
        select(VendorOrderItem)
        .where(VendorOrderItem.order_id == order.order_id)
        .order_by(VendorOrderItem.position)
    )
    address = order.address_snapshot
    return OrderDetailOut(
        **_summary(order).model_dump(),
        subtotal_paise=order.subtotal_paise,
        delivery_fee_paise=order.delivery_fee_paise,
        commission_bps=order.commission_bps,
        commission_paise=order.commission_paise,
        items=[OrderItemOut.model_validate(item, from_attributes=True) for item in items],
        customer_name=order.customer_name,
        customer_phone=order.customer_phone if order.status in PHONE_SHOWN else None,
        address=None if address is None else OrderAddressOut.model_validate(address),
        confirmed_at=order.confirmed_at,
        shipped_at=order.shipped_at,
        delivered_at=order.delivered_at,
        cancelled_at=order.cancelled_at,
        cancel_reason=order.cancel_reason,
        version=order.version,
    )


@router.get("/{order_id}/events")
async def get_order_history(
    order_id: uuid.UUID, response: Response, db: Db, scope: Scope
) -> OrderHistoryOut:
    """The statuses Core has reported for the order, in Core's order (its `version`)."""
    no_store(response)
    order = await _own_order(db, scope, order_id)
    facts = await db.scalars(
        select(VendorOrderFact)
        .where(
            VendorOrderFact.order_id == order.order_id,
            VendorOrderFact.to_status.is_not(None),
            VendorOrderFact.version.is_not(None),
        )
        # One per version: the one that says when (a re-sent `order.placed` does not).
        .order_by(VendorOrderFact.version, VendorOrderFact.occurred_at.asc().nulls_last())
    )
    entries: dict[int | None, OrderHistoryEntryOut] = {}
    for fact in facts:
        status = OrderStatus(fact.to_status or "")
        placed = order.placed_at if status == OrderStatus.PLACED else None
        entries.setdefault(
            fact.version,
            OrderHistoryEntryOut(status=status, at=fact.occurred_at or placed, reason=fact.reason),
        )
    return OrderHistoryOut(events=list(entries.values()))


async def _ask(
    request: Request,
    db: Db,
    scope: VendorScope,
    order_id: uuid.UUID,
    action: str,
    detail: BaseModel | None = None,
) -> OrderState:
    order = await _own_order(db, scope, order_id)
    return await ask_core(
        db,
        request.app.state.core,
        order_id=order.order_id,
        vendor_id=scope.vendor_id,
        actor=Actor("vendor", scope.user_id),
        action=action,
        read=order_state,
        detail=None if detail is None else detail.model_dump(exclude_none=True),
        seller=True,
    )


@router.post("/{order_id}/confirm", dependencies=WRITE)
async def confirm_order(
    order_id: uuid.UUID, request: Request, response: Response, db: Db, scope: Scope
) -> OrderState:
    """`placed` to `confirmed`. Core refuses an unpaid online order (`409 payment_pending`)."""
    no_store(response)
    return await _ask(request, db, scope, order_id, "confirm")


@router.post("/{order_id}/cancel", dependencies=WRITE)
async def cancel_order(
    order_id: uuid.UUID,
    body: CancelOrderRequest,
    request: Request,
    response: Response,
    db: Db,
    scope: Scope,
) -> OrderState:
    no_store(response)
    return await _ask(request, db, scope, order_id, "cancel", body)


@router.post("/{order_id}/ship", dependencies=WRITE)
async def ship_order(
    order_id: uuid.UUID,
    request: Request,
    response: Response,
    db: Db,
    scope: Scope,
    body: ShipOrderRequest | None = None,
) -> OrderState:
    """`confirmed` to `shipped`; the courier details are optional."""
    no_store(response)
    return await _ask(request, db, scope, order_id, "ship", body)
