"""Core's side of `POST /internal/v1/events`, for the tests: its example events (contracts/events),
its signature and the receiver app over the test's session, as the receiver's database role."""

import copy
import json
import time
import uuid
from collections.abc import AsyncIterator, Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import httpx
from fastapi import FastAPI
from shazlo_security.signing import RequestSigner, SigningKey
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from support import RECEIVER_ROLE, sessions_as

from vendor_api.core.settings import Settings
from vendor_api.db.base import Base
from vendor_api.db.models import (
    InboxEvent,
    Vendor,
    VendorDeletedCustomer,
    VendorOrder,
    VendorOrderFact,
    VendorOrderItem,
)
from vendor_api.db.session import get_session
from vendor_api.events_app import create_events_app
from vendor_api.services.email import EmailService, EmailTemplate

CONTRACTS = Path(__file__).resolve().parents[3] / "contracts" / "events"
SECRET = "test-core-to-vendor-secret-0123456789abcdef"  # noqa: S105
KEY_ID = "k1"
PATH = "/internal/v1/events"
VENDOR_ID = uuid.UUID("9b2f1c3e-0d4a-4c1e-8f6a-2b7d5e9a1c30")  # the examples' vendor
CUSTOMER_ID = "3c0f7a52-6d8e-4b1a-9f2c-5a7e1d4b8c60"
ORDER_ID = uuid.UUID("11111111-1111-4111-8111-111111111111")
# The customer's personal details in the examples: none of them may be logged.
PERSONAL = ("Priya Example", "+919800000001", "12 Sample Lane", "Near the park", "411001")


def examples() -> list[dict[str, Any]]:
    """Core's example events, in the order things happened."""
    files = sorted((CONTRACTS / "examples").glob("*.json"))
    return [json.loads(file.read_text(encoding="utf-8")) for file in files]


def example(name: str) -> dict[str, Any]:
    (file,) = (CONTRACTS / "examples").glob(f"*-{name}.json")
    found: dict[str, Any] = json.loads(file.read_text(encoding="utf-8"))
    return found


def changed(name: str, event_id: str | None = None, **payload: Any) -> dict[str, Any]:
    """An example with a new event id and some payload fields replaced."""
    event = copy.deepcopy(example(name))
    event["event_id"] = event_id or str(uuid.uuid4())
    event["payload"].update(payload)
    if "version" in payload:
        event["version"] = payload["version"]
    return event


def headers(
    body: bytes,
    *,
    secret: str = SECRET,
    key_id: str = KEY_ID,
    timestamp: int | None = None,
    service: str = "core",
    method: str = "POST",
    target: str = PATH,
) -> dict[str, str]:
    """What Core sends: ADR 0003's `v2=` signature over the method, path, query and body."""
    stamp = int(time.time()) if timestamp is None else timestamp
    signer = RequestSigner(SigningKey(key_id, secret.encode()), lambda: stamp)
    return {
        "X-Service": service,
        **signer.headers(method, target.encode(), body),
        "Content-Type": "application/json",
    }


@dataclass
class Sent:
    to: str
    template: EmailTemplate
    context: dict[str, object]


class Recorder:
    def __init__(self) -> None:
        self.sent: list[Sent] = []

    async def send(self, to: str, template: EmailTemplate, context: Any) -> None:
        self.sent.append(Sent(to, template, dict(context)))


@dataclass
class Receiver:
    app: FastAPI
    http: httpx.AsyncClient
    emails: Recorder

    async def post(self, body: bytes, sent_headers: dict[str, str]) -> httpx.Response:
        return await self.http.post(PATH, content=body, headers=sent_headers)

    async def send(self, event: dict[str, Any]) -> httpx.Response:
        body = json.dumps(event).encode()
        return await self.post(body, headers(body))

    async def status_of(self, event: dict[str, Any]) -> str:
        response = await self.send(event)
        assert response.status_code == 200, response.text
        return str(response.json()["status"])


async def make_receiver(
    settings: Settings, override: Callable[..., Settings], session: AsyncSession
) -> AsyncIterator[Receiver]:
    session.add(
        Vendor(
            id=VENDOR_ID,
            name="Atelier",
            slug="atelier-orders",
            email="seller@atelier.test",
            phone="+911234567890",
            contact_name="Asha",
        )
    )
    await session.commit()
    app = create_events_app(
        override(settings, internal_hmac_secret_inbound=SECRET), readiness_checks={}
    )
    app.dependency_overrides[get_session] = sessions_as(session, RECEIVER_ROLE)
    recorder = Recorder()
    app.state.emails = EmailService(recorder, retry_delay_seconds=0)
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://vendor-events") as http:
        yield Receiver(app, http, recorder)


# Columns that say when this service stored a row, not what Core said.
_CLOCK_COLUMNS = {"received_at", "processed_at", "created_at", "updated_at"}


async def tables(session: AsyncSession) -> dict[str, list[dict[str, Any]]]:
    """Everything the events wrote, without this service's own clock."""
    found = {}
    for model in (InboxEvent, VendorOrderFact, VendorDeletedCustomer, VendorOrder, VendorOrderItem):
        table = Base.metadata.tables[model.__tablename__]
        columns = [c for c in table.columns if c.name not in _CLOCK_COLUMNS]
        rows = await session.execute(select(*columns).order_by(*table.primary_key.columns))
        found[table.name] = [dict(row) for row in rows.mappings()]
    return found
