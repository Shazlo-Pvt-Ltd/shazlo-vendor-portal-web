"""Sends commands to Core (ADR 0008; docs/05-api-design.md sections 8.1 and 8.2).

vendor-api never changes stock or an order itself: it asks Core, waits for the answer and shows
Core's new state. Requests are signed like the events (`shazlo_security.signing`, `v2=`).

**One deadline** (`COMMAND_DEADLINE`, 3 s) covers the command, retries included, because a seller
is waiting. A network error or a 5xx is retried while time remains.

**A retry cannot apply twice.** Every attempt carries the same `Idempotency-Key` and the same
bytes, and a stock command also names `expected_version`, so Core refuses a second write even if it
ignores the key. A caller whose command must not repeat across separate calls (a refund, a double
click) passes its own stable `idempotency_key`.

**Errors** are `CoreError`, an `ApiError`, so a route can let one through: the code is Core's (or
`service_unavailable`), the message is plain words, and `maybe_applied` says the change may have
been made although we could not confirm it. Never log headers or bodies here.
"""

import asyncio
import json
import logging
import uuid
from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any, Self
from urllib.parse import unquote

import httpx
from shazlo_security.signing import RequestSigner, SigningKey

from vendor_api.core.errors import ApiError
from vendor_api.core.logging import request_id_var
from vendor_api.core.settings import Settings
from vendor_api.services.signed_http import NoCookies, Signed, read_capped

logger = logging.getLogger(__name__)

COMMAND_DEADLINE = 3.0
# The pauses between attempts, so three attempts in all.
RETRY_BACKOFF = (0.1, 0.3)
MAX_RESPONSE_BYTES = 1024 * 1024
RETRIED_STATUSES = frozenset({408, 500, 502, 503, 504})

# Core's refusals a seller or admin can act on: code to (status, plain words). Anything else is our
# fault or Core's, not theirs, and becomes `service_unavailable`.
REFUSALS = {
    "not_found": (404, "This item was not found."),
    "validation_error": (422, "These values were not accepted."),
    "stock_below_reserved": (
        409,
        "Some of this stock is reserved for orders, so it cannot be set that low.",
    ),
    "version_conflict": (409, "This changed since you opened it. Reload and try again."),
    "invalid_transition": (409, "The order can no longer be changed this way. Reload it."),
    "payment_pending": (409, "This order has not been paid yet."),
    "vendor_not_approved": (403, "Your store is not approved to do this."),
    "idempotency_conflict": (409, "This request was already used for a different change."),
}

NOT_SENT = "We could not reach the store system. Nothing was changed. Try again."
UNCONFIRMED = (
    "We could not confirm this change. It may have been saved: reload to check before trying again."
)


class CoreError(ApiError):
    def __init__(
        self, status_code: int, code: str, message: str, *, maybe_applied: bool = False
    ) -> None:
        super().__init__(status_code, code, message)
        self.maybe_applied = maybe_applied


def _unavailable(maybe_applied: bool) -> CoreError:
    message = UNCONFIRMED if maybe_applied else NOT_SENT
    return CoreError(503, "service_unavailable", message, maybe_applied=maybe_applied)


@dataclass(frozen=True)
class InventoryState:
    """Core's numbers for one variant."""

    variant_id: uuid.UUID
    on_hand: int
    reserved: int
    available: int
    version: int


class CoreClient:
    """One per process (it pools connections); `close()` it on shutdown. No redirects, cookies,
    proxy or `.netrc` credentials, and no credential except the signature."""

    def __init__(
        self,
        base_url: str,
        signer: RequestSigner,
        *,
        transport: httpx.AsyncBaseTransport | None = None,
        deadline: float = COMMAND_DEADLINE,
        backoff: tuple[float, ...] = RETRY_BACKOFF,
    ) -> None:
        self._base_url = base_url.rstrip("/")
        self.deadline = deadline
        self._backoff = backoff
        self._http = httpx.AsyncClient(
            timeout=httpx.Timeout(deadline),
            follow_redirects=False,
            trust_env=False,
            auth=Signed(signer),
            transport=transport,
        )
        self._http.cookies.jar.set_policy(NoCookies())

    @classmethod
    def from_settings(cls, settings: Settings) -> Self:
        """Raises `service_unavailable` when the `CORE_*` settings are not set."""
        url = settings.core_api_url
        key_id = settings.core_signing_key_id
        secret = settings.core_signing_secret
        if url is None or key_id is None or secret is None:
            logger.error("a command for Core was asked for, but CORE_API_URL is not set")
            raise _unavailable(False)
        key = SigningKey(key_id, secret.get_secret_value().encode())
        return cls(url, RequestSigner(key))

    async def close(self) -> None:
        await self._http.aclose()

    async def set_stock(
        self, variant_id: uuid.UUID, *, on_hand: int, expected_version: int, actor: str
    ) -> InventoryState:
        """Sets `on_hand` in Core, which refuses `stock_below_reserved` and `version_conflict`.
        The caller checks that the variant is the seller's own: Core is not told the vendor."""
        answer = await self.command(
            "PUT",
            f"/internal/v1/inventory/{variant_id}",
            {"on_hand": on_hand, "expected_version": expected_version},
            actor=actor,
        )
        numbers = [answer.get(name) for name in ("on_hand", "reserved", "available", "version")]
        if answer.get("variant_id") != str(variant_id) or not all(
            type(number) is int for number in numbers
        ):
            logger.error("Core's inventory answer could not be read", extra={"alert": True})
            raise _unavailable(True)
        return InventoryState(variant_id, *numbers)  # type: ignore[arg-type]

    async def command(
        self,
        method: str,
        path: str,
        body: Mapping[str, Any],
        *,
        actor: str,
        idempotency_key: str | None = None,
    ) -> dict[str, Any]:
        """Sends one command and returns Core's JSON object. `actor` is `vendor_user:<id>` or
        `admin_user:<id>`; `path` starts `/internal/v1/`. Raises `CoreError`."""
        if not _internal_path(path):
            raise ValueError("a command path starts with /internal/v1/ and stays under it")
        headers = {
            "Content-Type": "application/json",
            "Idempotency-Key": idempotency_key or str(uuid.uuid4()),
            "X-Service": "vendor",
            "X-Actor": actor,
            "X-Request-Id": request_id_var.get() or uuid.uuid4().hex,
        }
        content = json.dumps(dict(body), separators=(",", ":"), sort_keys=True).encode()
        context = {"method": method, "path": path}
        # True once an attempt may have reached Core without our learning the result.
        unknown = False
        try:
            async with asyncio.timeout(self.deadline):
                for attempt in range(len(self._backoff) + 1):
                    if attempt:
                        await asyncio.sleep(self._backoff[attempt - 1])
                    in_flight_before, unknown = unknown, True
                    try:
                        async with self._http.stream(
                            method, self._base_url + path, content=content, headers=headers
                        ) as response:
                            status = response.status_code
                            raw = await read_capped(response, MAX_RESPONSE_BYTES)
                    except (httpx.ConnectError, httpx.ConnectTimeout, httpx.PoolTimeout) as error:
                        unknown = in_flight_before  # this attempt was never sent
                        logger.warning(
                            "Core could not be reached",
                            extra={**context, "reason": type(error).__name__},
                        )
                        continue
                    except httpx.HTTPError as error:
                        logger.warning(
                            "Core did not answer",
                            extra={**context, "reason": type(error).__name__},
                        )
                        continue
                    if status in RETRIED_STATUSES:
                        logger.warning("Core failed", extra={**context, "status": status})
                        continue
                    if status in (200, 202):
                        answer = _json_object(raw)
                        if answer is None:
                            logger.error(
                                "Core's answer could not be read", extra={**context, "alert": True}
                            )
                            raise _unavailable(True)
                        return answer
                    if 200 <= status < 300 or status >= 500:
                        # Any success or server failure may follow a change that was made.
                        logger.error(
                            "Core's answer was not one we know",
                            extra={**context, "status": status, "alert": True},
                        )
                        raise _unavailable(True)
                    raise _refusal(status, raw, in_flight_before, context)
        except TimeoutError:
            logger.warning("Core did not answer in time", extra=context)
        raise _unavailable(unknown)


def _internal_path(path: str) -> bool:
    """Whether `path` reaches Core as written: `.` and `..` segments are resolved and a fragment
    is dropped on the way, so an id holding one could reach a route outside `/internal/v1/`."""
    segments = unquote(path.partition("?")[0]).split("/")
    return path.startswith("/internal/v1/") and "#" not in path and not {".", ".."} & set(segments)


def _json_object(raw: bytes | None) -> dict[str, Any] | None:
    try:
        parsed = json.loads(raw or b"")
    except (ValueError, RecursionError):
        return None
    return parsed if isinstance(parsed, dict) else None


def _refusal(status: int, raw: bytes | None, unknown: bool, context: dict[str, str]) -> CoreError:
    """Core's error is `{"message": ..., "extra": {"code": ...}}` (design section 2). Its message
    is not passed on. `unknown`: an earlier attempt may have been applied."""
    extra = (_json_object(raw) or {}).get("extra")
    code = extra.get("code") if isinstance(extra, dict) else None
    known = REFUSALS.get(code) if isinstance(code, str) else None
    if isinstance(code, str) and known is not None and known[0] == status:
        # A stale version after a lost answer is most likely our own first attempt.
        if code == "version_conflict" and unknown:
            return CoreError(status, code, UNCONFIRMED, maybe_applied=True)
        return CoreError(status, code, known[1], maybe_applied=unknown)
    logger.error(
        "Core refused a command; check the CORE_* settings and both services' versions",
        extra={**context, "status": status, "alert": True},
    )
    return _unavailable(unknown)
