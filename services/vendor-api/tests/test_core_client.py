"""The command client for Core (docs/05-api-design.md section 8.2), against a stand-in Core that
checks the signature and, like the design, refuses a stale `expected_version`."""

import asyncio
import json
import logging
import socket
import uuid
from collections.abc import AsyncIterator, Callable, Iterator
from contextlib import asynccontextmanager
from typing import Any

import httpx
import pytest
from pydantic import ValidationError
from shazlo_security.signing import RequestSigner, RequestVerifier, SigningKey

from vendor_api.core.logging import request_id_var
from vendor_api.core.settings import Settings
from vendor_api.services.core_client import CoreClient, CoreError, InventoryState

SECRET = "core-command-test-secret-0123456789abcdef"
KEY = SigningKey("vendor-1", SECRET.encode())
BASE = "https://core.internal:8000"
ACTOR = "vendor_user:3f0c8a52-0000-0000-0000-000000000001"
VARIANT = uuid.UUID("11111111-2222-3333-4444-555555555555")

Step = Callable[[httpx.Request], "httpx.Response | None"]


def refusal(status: int, code: str) -> httpx.Response:
    return httpx.Response(status, json={"message": "core says no", "extra": {"code": code}})


class FakeCore:
    """One inventory row. `faults` are used up one per request before it behaves."""

    def __init__(self, *, reserved: int = 2, honours_keys: bool = True) -> None:
        self.on_hand, self.reserved, self.version = 5, reserved, 1
        self.honours_keys = honours_keys
        self.requests: list[httpx.Request] = []
        self.faults: list[str] = []
        self.applied = 0
        self._seen: dict[str, dict[str, Any]] = {}
        self._verifier = RequestVerifier([KEY], accept_v1=False)

    async def __call__(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        self._verifier.verify(
            dict(request.headers),
            request.content,
            method=request.method,
            target=request.url.raw_path,
        )
        fault = self.faults.pop(0) if self.faults else None
        if fault == "down":
            raise httpx.ConnectError("refused", request=request)
        if fault == "503":
            return httpx.Response(503)
        if fault == "slow":
            await asyncio.sleep(5)
        response = self._apply(request)
        if fault == "lost":  # applied, but the answer never arrives
            raise httpx.ReadError("connection reset", request=request)
        return response

    def _apply(self, request: httpx.Request) -> httpx.Response:
        key = request.headers["Idempotency-Key"]
        if self.honours_keys and key in self._seen:
            return httpx.Response(200, json=self._seen[key])
        body = json.loads(request.content)
        if body["expected_version"] != self.version:
            return refusal(409, "version_conflict")
        if body["on_hand"] < self.reserved:
            return refusal(409, "stock_below_reserved")
        self.on_hand, self.version = body["on_hand"], self.version + 1
        self.applied += 1
        state = {
            "variant_id": str(VARIANT),
            "on_hand": self.on_hand,
            "reserved": self.reserved,
            "available": self.on_hand - self.reserved,
            "version": self.version,
        }
        self._seen[key] = state
        return httpx.Response(200, json=state)


@asynccontextmanager
async def client_for(
    handler: Callable[[httpx.Request], Any] | None, *, base: str = BASE, deadline: float = 2.0
) -> AsyncIterator[CoreClient]:
    client = CoreClient(
        base,
        RequestSigner(KEY),
        transport=None if handler is None else httpx.MockTransport(handler),
        deadline=deadline,
        backoff=(0.0, 0.0),
    )
    try:
        yield client
    finally:
        await client.close()


async def set_stock(client: CoreClient, on_hand: int = 9, version: int = 1) -> InventoryState:
    return await client.set_stock(VARIANT, on_hand=on_hand, expected_version=version, actor=ACTOR)


@pytest.fixture
def request_id() -> Iterator[str]:
    token = request_id_var.set("req-abc123")
    yield "req-abc123"
    request_id_var.reset(token)


async def test_sends_a_signed_command_and_returns_cores_numbers(request_id: str) -> None:
    core = FakeCore()
    async with client_for(core) as client:
        state = await set_stock(client)

    assert state == InventoryState(VARIANT, on_hand=9, reserved=2, available=7, version=2)
    (sent,) = core.requests  # the signature was verified by the stand-in
    assert sent.method == "PUT"
    assert str(sent.url) == f"{BASE}/internal/v1/inventory/{VARIANT}"
    assert json.loads(sent.content) == {"on_hand": 9, "expected_version": 1}
    assert sent.headers["Content-Type"] == "application/json"
    assert sent.headers["X-Service"] == "vendor"
    assert sent.headers["X-Actor"] == ACTOR
    assert sent.headers["X-Request-Id"] == request_id
    assert sent.headers["Idempotency-Key"]
    assert "Authorization" not in sent.headers


@pytest.mark.parametrize("on_hand", [2, 2**62])
async def test_boundary_and_huge_numbers_are_sent_unchanged(on_hand: int) -> None:
    core = FakeCore()
    async with client_for(core) as client:
        assert (await set_stock(client, on_hand)).on_hand == on_hand


async def test_zero_stock() -> None:
    async with client_for(FakeCore(reserved=0)) as client:
        assert (await set_stock(client, 0)).available == 0


@pytest.mark.parametrize(
    ("on_hand", "version", "code"),
    [(1, 1, "stock_below_reserved"), (9, 7, "version_conflict")],
)
async def test_cores_refusal_keeps_its_code_and_is_not_retried(
    on_hand: int, version: int, code: str
) -> None:
    core = FakeCore()
    async with client_for(core) as client:
        with pytest.raises(CoreError) as caught:
            await set_stock(client, on_hand, version)

    assert (caught.value.status_code, caught.value.code) == (409, code)
    assert not caught.value.maybe_applied
    assert caught.value.message != "core says no"  # our own plain words
    assert len(core.requests) == 1
    assert core.applied == 0


@pytest.mark.parametrize("fault", ["down", "503", "lost"])
async def test_a_retried_request_applies_once(fault: str) -> None:
    core = FakeCore()
    core.faults = [fault]
    async with client_for(core) as client:
        state = await set_stock(client)

    assert (state.on_hand, state.version, core.applied) == (9, 2, 1)
    first, second = core.requests
    assert first.headers["Idempotency-Key"] == second.headers["Idempotency-Key"]
    assert first.content == second.content


async def test_without_idempotency_the_version_still_stops_a_second_write() -> None:
    core = FakeCore(honours_keys=False)
    core.faults = ["lost"]
    async with client_for(core) as client:
        with pytest.raises(CoreError) as caught:
            await set_stock(client)

    assert core.applied == 1
    assert caught.value.code == "version_conflict"
    assert caught.value.maybe_applied  # it may have been our own first attempt
    assert "may" in caught.value.message


async def test_the_callers_idempotency_key_is_used() -> None:
    core = FakeCore()
    async with client_for(core) as client:
        await client.command(
            "PUT",
            f"/internal/v1/inventory/{VARIANT}",
            {"on_hand": 9, "expected_version": 1},
            actor=ACTOR,
            idempotency_key="bulk-42",
        )
    assert core.requests[0].headers["Idempotency-Key"] == "bulk-42"


async def test_two_saves_get_different_keys() -> None:
    core = FakeCore()
    async with client_for(core) as client:
        await set_stock(client)
        await set_stock(client, version=2)
    first, second = core.requests
    assert first.headers["Idempotency-Key"] != second.headers["Idempotency-Key"]


async def test_core_down() -> None:
    with socket.socket() as free:
        free.bind(("127.0.0.1", 0))
        port = free.getsockname()[1]
    # A real socket with nothing listening. Windows takes about 2 s to refuse a connection.
    async with client_for(None, base=f"http://127.0.0.1:{port}", deadline=15) as client:
        with pytest.raises(CoreError) as caught:
            await set_stock(client)

    assert (caught.value.status_code, caught.value.code) == (503, "service_unavailable")
    assert not caught.value.maybe_applied
    assert "Nothing was changed" in caught.value.message


async def test_core_keeps_failing() -> None:
    core = FakeCore()
    core.faults = ["503", "503", "503", "503"]
    async with client_for(core) as client:
        with pytest.raises(CoreError) as caught:
            await set_stock(client)

    assert len(core.requests) == 3
    assert caught.value.code == "service_unavailable"
    assert caught.value.maybe_applied


async def test_core_slow_stops_at_the_deadline() -> None:
    core = FakeCore()
    core.faults = ["slow"]
    loop = asyncio.get_running_loop()
    started = loop.time()
    async with client_for(core, deadline=0.2) as client:
        with pytest.raises(CoreError) as caught:
            await set_stock(client)

    assert loop.time() - started < 2
    assert caught.value.code == "service_unavailable"
    assert caught.value.maybe_applied
    assert "may" in caught.value.message


def test_the_default_deadline_is_the_designs_three_seconds() -> None:
    assert CoreClient(BASE, RequestSigner(KEY)).deadline == 3.0


@pytest.mark.parametrize(
    "answer",
    [
        httpx.Response(401, json={"extra": {"code": "unauthenticated"}}),
        httpx.Response(403),
        httpx.Response(404),  # a wrong address, not "no such variant"
        httpx.Response(302, headers={"Location": "http://elsewhere.test/"}),
        httpx.Response(429),
    ],
)
async def test_a_fault_that_is_not_the_sellers_is_unavailable(answer: httpx.Response) -> None:
    calls: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(request)
        return answer

    async with client_for(handler) as client:
        with pytest.raises(CoreError) as caught:
            await set_stock(client)

    # Never a 401: that would sign the seller out of the portal.
    assert (caught.value.status_code, caught.value.code) == (503, "service_unavailable")
    assert not caught.value.maybe_applied
    assert len(calls) == 1


async def test_not_found_from_core() -> None:
    async with client_for(lambda _: refusal(404, "not_found")) as client:
        with pytest.raises(CoreError) as caught:
            await set_stock(client)
    assert (caught.value.status_code, caught.value.code) == (404, "not_found")


@pytest.mark.parametrize(
    "answer",
    [
        httpx.Response(200, content=b"<html>"),
        httpx.Response(200, json=[1]),
        httpx.Response(200, json={"on_hand": 9}),
        httpx.Response(200, content=b"x" * 2_000_000),
    ],
)
async def test_an_unreadable_success_is_not_reported_as_saved(answer: httpx.Response) -> None:
    async with client_for(lambda _: answer) as client:
        with pytest.raises(CoreError) as caught:
            await set_stock(client)
    assert caught.value.code == "service_unavailable"
    assert caught.value.maybe_applied


async def test_only_internal_paths_can_be_commanded() -> None:
    async with client_for(FakeCore()) as client:
        with pytest.raises(ValueError):
            await client.command("POST", "http://elsewhere.test/", {}, actor=ACTOR)


async def test_logs_never_hold_the_secret_or_signature(caplog: pytest.LogCaptureFixture) -> None:
    core = FakeCore()
    core.faults = ["down", "503", "503"]
    with caplog.at_level(logging.DEBUG):
        async with client_for(core) as client:
            with pytest.raises(CoreError):
                await set_stock(client)

    logged = " ".join(f"{record.getMessage()} {record.__dict__}" for record in caplog.records)
    assert "Core" in logged
    assert SECRET not in logged
    for request in core.requests:
        assert request.headers["X-Shazlo-Signature"] not in logged


# --- Settings ------------------------------------------------------------------------------------

CORE = {"core_api_url": BASE, "core_signing_key_id": "vendor-1", "core_signing_secret": SECRET}


def test_no_core_settings_means_unavailable(settings: Settings) -> None:
    with pytest.raises(CoreError) as caught:
        CoreClient.from_settings(settings)
    assert caught.value.code == "service_unavailable"
    assert not caught.value.maybe_applied


async def test_client_from_settings(settings: Settings, override: Callable[..., Settings]) -> None:
    configured = override(settings, **CORE)
    client = CoreClient.from_settings(configured)
    await client.close()
    assert SECRET not in repr(configured)


@pytest.mark.parametrize(
    "changes",
    [
        {"core_signing_secret": None},
        {"core_api_url": None},
        {"core_signing_key_id": "bad id"},
        {"core_signing_secret": "short"},
        {"core_api_url": "ftp://core"},
        {"core_api_url": "http://core.internal"},  # https outside dev
        {"core_api_url": "https://user:pw@core"},
    ],
)
def test_bad_core_settings_are_refused(
    settings: Settings, override: Callable[..., Settings], changes: dict[str, object]
) -> None:
    with pytest.raises(ValidationError):
        override(settings, **{**CORE, **changes})


# --- Answers that leave the outcome open, and addresses that leave the internal routes ------------


@pytest.mark.parametrize("status", [201, 204, 501, 507, 520, 524])
async def test_an_answer_that_may_have_applied_is_not_reported_as_unchanged(status: int) -> None:
    async with client_for(lambda _: httpx.Response(status)) as client:
        with pytest.raises(CoreError) as caught:
            await set_stock(client)

    assert (caught.value.status_code, caught.value.code) == (503, "service_unavailable")
    assert caught.value.maybe_applied
    assert "Nothing was changed" not in caught.value.message


@pytest.mark.parametrize(
    "path",
    [
        "/internal/v1/orders/../../admin",
        "/internal/v1/orders/..",
        "/internal/v1/orders/%2E%2e/refund",
        "/internal/v1/orders/./refund",
        "/internal/v1/orders/1#/refund",
    ],
)
async def test_a_path_that_would_be_rewritten_is_never_sent(path: str) -> None:
    core = FakeCore()
    async with client_for(core) as client:
        with pytest.raises(ValueError):
            await client.command("POST", path, {}, actor=ACTOR)
    assert core.requests == []


@pytest.mark.parametrize("name", ["core", "central"])
@pytest.mark.parametrize("port", ["abc", "99999"])
def test_an_address_with_an_impossible_port_stops_the_start(
    settings: Settings, override: Callable[..., Settings], name: str, port: str
) -> None:
    changes = {
        f"{name}_api_url": f"https://{name}.internal:{port}",
        f"{name}_signing_key_id": "vendor-1",
        f"{name}_signing_secret": SECRET,
    }
    with pytest.raises(ValidationError, match=f"{name.upper()}_API_URL"):
        override(settings, **changes)


async def test_many_commands_at_once_apply_one_of_them() -> None:
    core = FakeCore()
    async with client_for(core) as client:
        results = await asyncio.gather(
            *(set_stock(client, on_hand) for on_hand in range(6, 16)), return_exceptions=True
        )

    saved = [r for r in results if isinstance(r, InventoryState)]
    refused = [r for r in results if isinstance(r, CoreError)]
    assert (len(saved), len(refused), core.applied) == (1, 9, 1)
    assert {r.code for r in refused} == {"version_conflict"}
    assert len({r.headers["Idempotency-Key"] for r in core.requests}) == 10
