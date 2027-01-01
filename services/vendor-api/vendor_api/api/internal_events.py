"""`POST /internal/v1/events`: Core's events (docs/05-api-design.md section 8.3).

Mounted only by the events app (`vendor_api.events_app`), which is never published: neither the
seller app nor the admin app has this route.
"""

import logging
from typing import Annotated

from fastapi import APIRouter, BackgroundTasks, Depends, Request
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncSession

from vendor_api.core.errors import ApiError
from vendor_api.db.session import get_session
from vendor_api.services import internal_auth, order_events

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/internal/v1", tags=["internal"])

_MESSAGES = {
    "validation_error": "The event does not match the contract",
    "unknown_event_type": "This event type is not known",
    "unknown_vendor": "The event names a vendor that does not exist",
    "vendor_mismatch": "The event names another vendor than the order's",
}


@router.post("/events")
async def receive_event(
    request: Request,
    background: BackgroundTasks,
    db: Annotated[AsyncSession, Depends(get_session)],
) -> dict[str, str]:
    body = await request.body()
    # The path and query as received, still percent-encoded: what Core signed.
    target = request.scope["raw_path"] + b"?" + request.scope["query_string"]
    refused = internal_auth.refusal(
        request.app.state.inbound_verifier,
        request.headers,
        body,
        method=request.method,
        target=target,
    )
    if refused is not None:
        logger.warning("internal request refused", extra={"reason": refused})
        raise ApiError(401, "unauthenticated", "The request could not be verified")
    try:
        event = order_events.parse(body)
        outcome = await order_events.apply(db, event)
        await db.commit()
    except order_events.EventRejected as error:
        await db.rollback()
        logger.error(
            "event rejected",
            extra={"code": error.code, "fields": [found["loc"] for found in error.details or []]},
        )
        raise ApiError(422, error.code, _MESSAGES[error.code], details=error.details) from None
    except SQLAlchemyError as error:
        await db.rollback()
        # The kind of error only: Postgres's message repeats the row, customer details included.
        logger.error(
            "event not stored",
            extra={
                "error": type(error).__name__,
                "sqlstate": getattr(getattr(error, "orig", None), "sqlstate", None),
            },
        )
        raise ApiError(500, "internal_error", "Internal server error") from None
    for email in outcome.emails:
        request.app.state.emails.queue(background, email)
    logger.info(
        "event received",
        extra={"event_id": str(event.event_id), "type": event.type, "status": outcome.status},
    )
    return {"status": outcome.status}
