import json
import logging
import re
import time
import uuid

from starlette.datastructures import MutableHeaders
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from vendor_api.core.logging import request_id_var

REQUEST_ID_HEADER = "X-Request-ID"
# Checked with `fullmatch`: with `match`, `$` also matches before a trailing newline.
_VALID_REQUEST_ID = re.compile(r"[A-Za-z0-9._-]{1,64}")

logger = logging.getLogger("vendor_api.access")


class RequestIdMiddleware:
    """Gives each request an ID (from `X-Request-ID` if sane), echoes it and logs the request."""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        # Latin-1 maps every byte, so a header that is not UTF-8 is simply an unusable ID (replaced
        # below) instead of a UnicodeDecodeError and a 500.
        raw = dict(scope["headers"]).get(REQUEST_ID_HEADER.lower().encode(), b"")
        incoming = raw.decode("latin-1")
        request_id = incoming if _VALID_REQUEST_ID.fullmatch(incoming) else uuid.uuid4().hex
        scope.setdefault("state", {})["request_id"] = request_id
        token = request_id_var.set(request_id)
        started = time.perf_counter()
        status = 500

        async def send_with_id(message: Message) -> None:
            nonlocal status
            if message["type"] == "http.response.start":
                status = message["status"]
                MutableHeaders(scope=message)[REQUEST_ID_HEADER] = request_id
            await send(message)

        try:
            await self.app(scope, receive, send_with_id)
        finally:
            logger.info(
                "request",
                extra={
                    "method": scope["method"],
                    "path": scope["path"],
                    "status": status,
                    "duration_ms": round((time.perf_counter() - started) * 1000, 2),
                },
            )
            request_id_var.reset(token)


class BodyLimitMiddleware:
    """Refuses a request body over its path's limit (413 `content_too_large`) before the app reads
    it. For routes anyone may call: validating and echoing the problems of a huge body costs work
    and memory, and happens before the route's rate limit. A path ending in `/*` covers
    everything under it that has no entry of its own; a `None` entry exempts its path."""

    def __init__(self, app: ASGIApp, limits: dict[str, int | None]) -> None:
        self.app = app
        self.limits = limits

    def _limit_for(self, path: str) -> int | None:
        if path in self.limits:
            return self.limits[path]
        return next(
            (
                limit
                for pattern, limit in self.limits.items()
                if pattern.endswith("/*") and path.startswith(pattern[:-1])
            ),
            None,
        )

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        limit = self._limit_for(scope["path"]) if scope["type"] == "http" else None
        if limit is None:
            await self.app(scope, receive, send)
            return

        # Read it all here (at most `limit` and one chunk): a chunked body declares no length.
        body = bytearray()
        more = True
        while more:
            message = await receive()
            if message["type"] != "http.request":  # the client went away
                return
            body += message.get("body", b"")
            if len(body) > limit:
                await self._refuse(scope, send)
                return
            more = message.get("more_body", False)

        replayed = False

        async def replay() -> Message:
            nonlocal replayed
            if replayed:
                return await receive()
            replayed = True
            return {"type": "http.request", "body": bytes(body), "more_body": False}

        await self.app(scope, replay, send)

    async def _refuse(self, scope: Scope, send: Send) -> None:
        error = {
            "code": "content_too_large",
            "message": "The request is too large.",
            "request_id": scope.get("state", {}).get("request_id"),
        }
        payload = json.dumps({"error": error}).encode()
        headers = [
            (b"content-type", b"application/json"),
            (b"content-length", str(len(payload)).encode()),
        ]
        await send({"type": "http.response.start", "status": 413, "headers": headers})
        await send({"type": "http.response.body", "body": payload})
