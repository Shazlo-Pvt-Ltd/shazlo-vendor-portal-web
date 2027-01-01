"""Core's event schemas (contracts/events) against the examples and the receiver."""

import hashlib
import hmac
import json
import re
from collections.abc import AsyncIterator, Callable
from typing import Any

import pytest
from jsonschema import Draft202012Validator
from order_events_support import (
    CONTRACTS,
    Receiver,
    changed,
    examples,
    make_receiver,
)
from sqlalchemy.ext.asyncio import AsyncSession

from vendor_api.core.settings import Settings
from vendor_api.services import internal_auth
from vendor_api.services.order_events import EVENT_TYPES


def schema(event_type: str) -> dict[str, Any]:
    path = CONTRACTS / "schemas" / f"{event_type}.schema.json"
    found: dict[str, Any] = json.loads(path.read_text(encoding="utf-8"))
    return found


def validator(event_type: str) -> Draft202012Validator:
    return Draft202012Validator(
        schema(event_type), format_checker=Draft202012Validator.FORMAT_CHECKER
    )


def test_the_receiver_takes_exactly_the_contracts_event_types() -> None:
    files = (CONTRACTS / "schemas").glob("*.schema.json")
    assert {file.name.removesuffix(".schema.json") for file in files} == set(EVENT_TYPES)
    assert {event["type"] for event in examples()} == set(EVENT_TYPES)


@pytest.mark.parametrize("event", examples(), ids=lambda event: str(event["type"]))
def test_every_example_matches_its_schema(event: dict[str, Any]) -> None:
    Draft202012Validator.check_schema(schema(event["type"]))
    assert list(validator(event["type"]).iter_errors(event)) == []


@pytest.fixture
async def receiver(
    settings: Settings, override: Callable[..., Settings], session: AsyncSession
) -> AsyncIterator[Receiver]:
    async for made in make_receiver(settings, override, session):
        yield made


async def test_the_documented_test_vector(receiver: Receiver) -> None:
    """contracts/README.md gives Core one signed request: the bytes, and the signature worked
    out here with nothing of ours, must be what the receiver takes."""
    readme = (CONTRACTS.parent / "README.md").read_text(encoding="utf-8")

    def documented(label: str) -> str:
        (value,) = re.findall(rf"^{re.escape(label)}: +(\S+)$", readme, flags=re.MULTILINE)
        return str(value)

    (body,) = re.findall(r'^\{"event_id".*\}$', readme, flags=re.MULTILINE)
    secret, timestamp = documented("secret"), int(documented("timestamp"))
    message = f"v2\n{timestamp}\nPOST\n/internal/v1/events\n{body}".encode()
    signature = "v2=" + hmac.new(secret.encode(), message, hashlib.sha256).hexdigest()
    assert documented("signature") == signature
    assert int(documented("body bytes")) == len(body.encode())

    receiver.app.state.inbound_verifier = internal_auth.verifier(
        documented("key id"), secret.encode(), clock=lambda: timestamp
    )
    sent = {
        "X-Service": "core",
        "X-Shazlo-Key-Id": documented("key id"),
        "X-Shazlo-Timestamp": str(timestamp),
        "X-Shazlo-Signature": signature,
    }
    response = await receiver.post(body.encode(), sent)
    assert (response.status_code, response.json()) == (200, {"status": "accepted"})


def without_each_required_field() -> list[tuple[str, str, str]]:
    found = []
    for event_type in sorted(EVENT_TYPES):
        document = schema(event_type)
        found += [(event_type, "", field) for field in document["required"] if field != "type"]
        payload = document["properties"]["payload"]
        found += [(event_type, "payload", field) for field in payload["required"]]
    return found


@pytest.mark.parametrize(("event_type", "where", "field"), without_each_required_field())
async def test_what_the_schema_requires_the_receiver_requires(
    receiver: Receiver, event_type: str, where: str, field: str
) -> None:
    name = next(e for e in examples() if e["type"] == event_type)
    event = json.loads(json.dumps(name))
    del (event[where] if where else event)[field]
    assert list(validator(event_type).iter_errors(event))
    response = await receiver.send(event)
    assert response.status_code == 422, f"{event_type} without {where}.{field} was taken"


async def test_the_largest_order_the_schema_allows_is_taken(receiver: Receiver) -> None:
    event = changed("order-placed")
    item = event["payload"]["items"][0]
    # The longest text in an Indian script, escaped as `json.dumps` sends it by default, and the
    # longest address of a photo.
    item.update(title="क" * 300, size="क" * 40, color="क" * 60)
    item["image_url"] = "https://images.test/" + "a" * 1980
    event["payload"]["items"] = [item] * 200
    assert list(validator("order.placed").iter_errors(event)) == []
    assert await receiver.status_of(event) == "accepted"


async def test_fields_the_schema_does_not_require_may_be_left_out(receiver: Receiver) -> None:
    event = changed("order-placed")
    del event["payload"]["confirmation_due_at"]
    for key in ("line2", "landmark"):
        del event["payload"]["address"][key]
    for key in ("size", "color", "image_url"):
        del event["payload"]["items"][0][key]
    assert list(validator("order.placed").iter_errors(event)) == []
    assert await receiver.status_of(event) == "accepted"
