"""ASGI middleware both services run: a limit on request bodies and the security headers.

Plain ASGI, without Starlette: this package does not depend on a web framework.
"""

import asyncio
import json
from collections.abc import Awaitable, Callable, Mapping, MutableMapping
from typing import Any

Scope = MutableMapping[str, Any]
Message = MutableMapping[str, Any]
Receive = Callable[[], Awaitable[Message]]
Send = Callable[[Message], Awaitable[None]]
ASGIApp = Callable[[Scope, Receive, Send], Awaitable[None]]

# What a request body may hold on a path without a limit of its own: over twice the longest valid
# body of any such route (a brand page of 4-byte characters is about 22 KB).
DEFAULT_BODY_BYTES = 64 * 1024
# How long a whole body may take to arrive. The portals give a request 15 seconds, and a file they
# import 120.
BODY_SECONDS = 30.0
STREAMED_BODY_SECONDS = 120.0
# How long an answer sent before the body is in waits for the rest of it (see `_hang_up`).
LINGER_SECONDS = 5.0
CLOSE = (b"connection", b"close")

# For answers that are data, never a page: nothing in them may load, run or be framed.
CONTENT_SECURITY_POLICY = "default-src 'none'; frame-ancestors 'none'"
# FastAPI's Swagger UI is a page with scripts. Served outside production only.
DOCS_PATHS = frozenset({"/docs", "/docs/oauth2-redirect"})


class _BodyTooSlow(Exception):
    """A streamed body did not arrive in time."""


def _declared_length(scope: Scope) -> int | None:
    for name, value in scope["headers"]:
        if name.lower() == b"content-length":
            return int(value) if value.isdigit() else None
    return None


def _announces_body(scope: Scope) -> bool:
    names = {name.lower() for name, _ in scope["headers"]}
    return b"transfer-encoding" in names or (
        b"content-length" in names and _declared_length(scope) != 0
    )


class BodyLimitMiddleware:
    """Refuses a request body that is too large (413 `content_too_large`) or too slow to arrive
    (408 `request_timeout`) before the app reads it, and so before it is parsed and before any
    token or rate limit is checked.

    Every path has the `default` limit unless `limits` names it. A pattern ending in `/*` covers
    everything under it that has no entry of its own. A `None` entry is for a route that reads its
    body itself, as a stream, under its own size limit: only the time is limited here. It names its
    method (`"POST /files"`), because another method on that path can reach a route that does not.

    An answer sent before the whole body is in, by the route or here, closes the connection: the
    server would otherwise go on reading the rest, for as long as the client sends it.

    Add it first, so it runs inside CORS and the request ID and its refusals carry both.
    """

    def __init__(
        self,
        app: ASGIApp,
        *,
        limits: Mapping[str, int | None] | None = None,
        default: int = DEFAULT_BODY_BYTES,
        seconds: float = BODY_SECONDS,
        streamed_seconds: float = STREAMED_BODY_SECONDS,
        linger_seconds: float = LINGER_SECONDS,
    ) -> None:
        self.app = app
        self.limits = dict(limits or {})
        for path, limit in self.limits.items():
            if limit is None and (path.startswith("/") or path.endswith("/*")):
                raise ValueError(f"{path}: an entry without a limit names one method and path")
        self.default = default
        self.seconds = seconds
        self.streamed_seconds = streamed_seconds
        self.linger_seconds = linger_seconds

    def _limit_for(self, method: str, path: str) -> int | None:
        for entry in (f"{method} {path}", path):
            if entry in self.limits:
                return self.limits[entry]
        return next(
            (
                limit
                for pattern, limit in self.limits.items()
                if pattern.endswith("/*") and path.startswith(pattern[:-1])
            ),
            self.default,
        )

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        limit = self._limit_for(scope["method"], scope["path"])
        if limit is None:
            await self._stream(scope, receive, send)
            return

        declared = _declared_length(scope)
        if declared is not None and declared > limit:
            await self._too_large(scope, receive, send, more=True)
            return
        # Read it all here (at most `limit` and one chunk): a chunked body declares no length.
        body = bytearray()
        more = True
        try:
            async with asyncio.timeout(self.seconds):
                while more:
                    message = await receive()
                    if message["type"] != "http.request":  # the client went away
                        return
                    body += message.get("body", b"")
                    more = message.get("more_body", False)
                    if len(body) > limit:
                        break
        except TimeoutError:
            await self._too_slow(scope, send)
            return
        if len(body) > limit:
            await self._too_large(scope, receive, send, more=more)
            return

        replayed = False

        async def replay() -> Message:
            nonlocal replayed
            if replayed:
                return await receive()
            replayed = True
            return {"type": "http.request", "body": bytes(body), "more_body": False}

        await self.app(scope, replay, send)

    async def _stream(self, scope: Scope, receive: Receive, send: Send) -> None:
        """Hands the body to the app as it arrives, for as long as a streamed body may take."""
        deadline = asyncio.get_running_loop().time() + self.streamed_seconds
        complete = started = early = answered = False

        async def timed_receive() -> Message:
            nonlocal complete
            if complete:  # waiting for the client to go away, not for its body
                return await receive()
            try:
                async with asyncio.timeout_at(deadline):
                    message = await receive()
            except TimeoutError:
                raise _BodyTooSlow from None
            complete = not message.get("more_body", False)
            return message

        async def watched_send(message: Message) -> None:
            nonlocal started, early, answered
            if message["type"] == "http.response.start":
                started, early = True, not complete
                if early:
                    message = {**message, "headers": [*message.get("headers", []), CLOSE]}
            elif early and not message.get("more_body", False):
                answered = True  # ended below, once the app has let go of what it holds
                message = {**message, "more_body": True}
            await send(message)

        try:
            await self.app(scope, timed_receive, watched_send)
        except _BodyTooSlow:
            if started:
                raise
            await self._too_slow(scope, send)
        else:
            if answered:
                await self._hang_up(receive, send)

    async def _hang_up(self, receive: Receive, send: Send) -> None:
        """Ends an answer that is complete but for its last, empty message; the server then closes
        the connection. Closing while the client still sends can lose it the answer, so what
        arrives is thrown away for a moment first."""
        try:
            async with asyncio.timeout(self.linger_seconds):
                while (message := await receive())["type"] == "http.request":
                    if not message.get("more_body", False):
                        break
        except TimeoutError:
            pass
        await send({"type": "http.response.body", "body": b""})

    async def _too_large(self, scope: Scope, receive: Receive, send: Send, *, more: bool) -> None:
        """`more`: part of the body has not been read."""
        refusal = (413, "content_too_large", "The request is too large.")
        if more:
            await _refuse(scope, send, *refusal, CLOSE, more_body=True)
            await self._hang_up(receive, send)
        else:
            await _refuse(scope, send, *refusal)

    async def _too_slow(self, scope: Scope, send: Send) -> None:
        # The rest of the body is not wanted, so the connection cannot be used again.
        await _refuse(
            scope,
            send,
            408,
            "request_timeout",
            "The request took too long to arrive.",
            CLOSE,
        )


async def _refuse(
    scope: Scope,
    send: Send,
    status: int,
    code: str,
    message: str,
    *extra: tuple[bytes, bytes],
    more_body: bool = False,
) -> None:
    """The services' error shape, with the request ID their middleware put in the scope."""
    request_id = scope.get("state", {}).get("request_id")
    error = {"code": code, "message": message, "request_id": request_id}
    payload = json.dumps({"error": error}).encode()
    headers = [
        (b"content-type", b"application/json"),
        (b"content-length", str(len(payload)).encode()),
        *extra,
    ]
    await send({"type": "http.response.start", "status": status, "headers": headers})
    await send({"type": "http.response.body", "body": payload, "more_body": more_body})


def security_headers(*, production: bool) -> dict[str, str]:
    """The headers of every API answer. HSTS only in production: development is plain http."""
    headers = {
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "Content-Security-Policy": CONTENT_SECURITY_POLICY,
    }
    if production:
        headers["Strict-Transport-Security"] = "max-age=31536000"
    return headers


class SecurityHeadersMiddleware:
    """Adds `security_headers` to every answer, except those the route set itself. Outside
    production the docs pages carry no Content-Security-Policy, which would stop their scripts.

    CORS answers a preflight itself, outside `BodyLimitMiddleware`, and a real preflight has no
    body: one that announces a body gets its answer and the connection closes, so the server does
    not go on reading.

    The answer to an unhandled error is sent outside every middleware: its handler adds the headers.
    """

    def __init__(self, app: ASGIApp, *, production: bool) -> None:
        self.app = app
        self.production = production
        self.headers = [
            (name.lower().encode(), value.encode())
            for name, value in security_headers(production=production).items()
        ]

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        docs = not self.production and scope["path"] in DOCS_PATHS
        close = scope["method"] == "OPTIONS" and _announces_body(scope)

        async def send_with_headers(message: Message) -> None:
            if message["type"] == "http.response.start":
                headers = list(message.get("headers", []))
                present = {name.lower() for name, _ in headers}
                if docs:
                    present.add(b"content-security-policy")
                headers += [header for header in self.headers if header[0] not in present]
                if close and b"connection" not in present:
                    headers.append(CLOSE)
                message = {**message, "headers": headers}
            await send(message)

        await self.app(scope, receive, send_with_headers)
