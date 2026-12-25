"""The middleware both services run, driven as plain ASGI."""

import asyncio
import json
from collections.abc import Iterable

import pytest

from shazlo_security.asgi import (
    ASGIApp,
    BodyLimitMiddleware,
    Message,
    Receive,
    Scope,
    SecurityHeadersMiddleware,
    Send,
    security_headers,
)

LIMITS = {"POST /upload/file": None, "/upload/*": 30, "/upload/big": 50}


class App:
    """Reads its whole body, then answers 200. Knows what it was given."""

    def __init__(self) -> None:
        self.body: bytes | None = None

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        body, more = b"", True
        while more:
            message = await receive()
            body += message.get("body", b"")
            more = message.get("more_body", False)
        self.body = body
        await send({"type": "http.response.start", "status": 200, "headers": []})
        await send({"type": "http.response.body", "body": b"ok"})


class Client:
    """Sends `chunks`; after them it goes silent, or ends the body."""

    def __init__(self, chunks: Iterable[bytes], *, ends: bool = True) -> None:
        self.chunks = list(chunks)
        self.ends = ends
        self.read = 0
        self.read_before_answer: int | None = None
        self.sent: list[Message] = []

    async def receive(self) -> Message:
        if self.read == len(self.chunks):
            await asyncio.Event().wait()
        self.read += 1
        more = self.read < len(self.chunks) or not self.ends
        return {"type": "http.request", "body": self.chunks[self.read - 1], "more_body": more}

    async def send(self, message: Message) -> None:
        if self.read_before_answer is None:
            self.read_before_answer = self.read
        self.sent.append(message)

    @property
    def status(self) -> int:
        return int(self.sent[0]["status"])

    @property
    def headers(self) -> dict[bytes, bytes]:
        return dict(self.sent[0]["headers"])


def scope(path: str = "/x", length: bytes | None = None, method: str = "POST") -> Scope:
    headers = [] if length is None else [(b"content-length", length)]
    state = {"request_id": "r-1"}
    return {"type": "http", "method": method, "path": path, "headers": headers, "state": state}


async def call(app: ASGIApp, client: Client, request: Scope | None = None) -> None:
    await asyncio.wait_for(app(request or scope(), client.receive, client.send), 5)


def refusal(client: Client) -> tuple[int, str]:
    error = json.loads(client.sent[1]["body"])["error"]
    assert error["request_id"] == "r-1"
    return client.status, error["code"]


async def test_a_body_up_to_the_limit_reaches_the_app_whole() -> None:
    app, client = App(), Client([b"a" * 6, b"b" * 4])
    await call(BodyLimitMiddleware(app, default=10), client)
    assert (client.status, app.body) == (200, b"a" * 6 + b"b" * 4)


async def test_a_declared_length_over_the_limit_is_refused_unread() -> None:
    app, client = App(), Client([b"a" * 11])
    await call(BodyLimitMiddleware(app, default=10), client, scope(length=b"11"))
    assert refusal(client) == (413, "content_too_large")
    assert (client.read_before_answer, app.body) == (0, None)


@pytest.mark.parametrize("length", [None, b"5", b"-5", b"x"])
async def test_reading_stops_at_the_limit_whatever_was_declared(length: bytes | None) -> None:
    app, client = App(), Client([b"a" * 6] * 100)
    await call(BodyLimitMiddleware(app, default=10), client, scope(length=length))
    assert refusal(client) == (413, "content_too_large")
    assert (client.read_before_answer, app.body) == (2, None)


@pytest.mark.parametrize(
    ("path", "limit"),
    [
        ("/x", 10),
        ("/", 10),
        ("/upload", 10),
        ("/upload/other", 30),
        ("/upload/big", 50),
        # Only the exact path is exempt.
        ("/upload/file/", 30),
        ("/upload/file/template", 30),
    ],
)
async def test_every_path_has_a_limit(path: str, limit: int) -> None:
    for size, status in ((limit, 200), (limit + 1, 413)):
        client = Client([b"a" * size])
        await call(BodyLimitMiddleware(App(), limits=LIMITS, default=10), client, scope(path))
        assert client.status == status, size


async def test_an_exempt_path_streams_a_body_of_any_size() -> None:
    app, client = App(), Client([b"a" * 100] * 5)
    limited = BodyLimitMiddleware(app, limits=LIMITS, default=10)
    await call(limited, client, scope("/upload/file", b"500"))
    assert (client.status, app.body) == (200, b"a" * 500)


@pytest.mark.parametrize("length", [None, b"31"])
@pytest.mark.parametrize("method", ["GET", "PUT", "PATCH", "DELETE", "post"])
async def test_only_the_named_method_is_exempt(method: str, length: bytes | None) -> None:
    app, client = App(), Client([b"a" * 31])
    limited = BodyLimitMiddleware(app, limits=LIMITS, default=10)
    await call(limited, client, scope("/upload/file", length, method))
    assert refusal(client) == (413, "content_too_large")
    assert app.body is None


@pytest.mark.parametrize("entry", ["/upload/file", "/upload/*", "POST /upload/*"])
def test_an_exemption_names_one_method_and_path(entry: str) -> None:
    with pytest.raises(ValueError, match="names one method and path"):
        BodyLimitMiddleware(App(), limits={entry: None})


@pytest.mark.parametrize("path", ["/x", "/upload/file"])
async def test_a_body_that_never_ends_is_given_up_on(path: str) -> None:
    app, client = App(), Client([b"a"], ends=False)
    limited = BodyLimitMiddleware(app, limits=LIMITS, seconds=0.05, streamed_seconds=0.05)
    await call(limited, client, scope(path))
    assert refusal(client) == (408, "request_timeout")
    assert client.headers[b"connection"] == b"close"
    assert app.body is None


async def unread(_: Scope, __: Receive, send: Send) -> None:
    """A route that answers without reading its body, as one without a token does."""
    await send({"type": "http.response.start", "status": 401, "headers": [(b"x-own", b"1")]})
    await send({"type": "http.response.body", "body": b"no"})


@pytest.mark.parametrize(
    ("path", "length", "status"),
    [("/x", b"999", 413), ("/x", None, 413), ("/upload/file", b"999", 401)],
)
@pytest.mark.parametrize("ends", [True, False])
async def test_an_answer_before_the_end_of_the_body_closes_the_connection(
    path: str, length: bytes | None, status: int, ends: bool
) -> None:
    client = Client([b"a" * 11] * 3, ends=ends)
    limited = BodyLimitMiddleware(unread, limits=LIMITS, default=10, linger_seconds=0.05)
    await call(limited, client, scope(path, length))
    assert client.status == status
    assert client.headers[b"connection"] == b"close"
    assert client.read == 3  # what still arrived was read, and not for longer than the limit
    # The whole answer goes out first; only then does an empty message end it.
    _, answer, end = client.sent
    assert answer["body"]
    assert answer["more_body"] is True
    assert (end["body"], end.get("more_body", False)) == (b"", False)


@pytest.mark.parametrize("path", ["/x", "/upload/file"])
async def test_a_body_that_was_read_leaves_the_connection_open(path: str) -> None:
    for size in (5, 11):  # 11 is over the limit of /x, in its last message
        client = Client([b"a" * size])
        await call(BodyLimitMiddleware(App(), limits=LIMITS, default=10), client, scope(path))
        assert b"connection" not in client.headers
        assert len(client.sent) == 2


async def test_the_time_limit_is_on_the_body_not_on_the_answer() -> None:
    async def slow(_: Scope, receive: Receive, send: Send) -> None:
        await receive()
        await asyncio.sleep(0.1)
        await send({"type": "http.response.start", "status": 200, "headers": []})

    for path in ("/x", "/upload/file"):
        client = Client([b"a"])
        limited = BodyLimitMiddleware(slow, limits=LIMITS, seconds=0.05, streamed_seconds=0.05)
        await call(limited, client, scope(path))
        assert client.status == 200


async def test_a_client_that_goes_away_gets_no_answer() -> None:
    app, client = App(), Client([])

    async def gone() -> Message:
        return {"type": "http.disconnect"}

    await BodyLimitMiddleware(app)(scope(), gone, client.send)
    assert (client.sent, app.body) == ([], None)


async def answer_headers(*, production: bool, path: str = "/x") -> dict[bytes, bytes]:
    async def app(_: Scope, __: Receive, send: Send) -> None:
        own = [(b"Referrer-Policy", b"same-origin")]
        await send({"type": "http.response.start", "status": 200, "headers": own})

    client = Client([])
    await call(SecurityHeadersMiddleware(app, production=production), client, scope(path))
    names = [name.lower() for name, _ in client.sent[0]["headers"]]
    assert len(names) == len(set(names))
    return client.headers


async def test_every_answer_gets_the_security_headers_and_keeps_its_own() -> None:
    headers = await answer_headers(production=True)
    assert headers[b"x-content-type-options"] == b"nosniff"
    assert headers[b"content-security-policy"] == b"default-src 'none'; frame-ancestors 'none'"
    assert headers[b"strict-transport-security"] == b"max-age=31536000"
    assert headers[b"Referrer-Policy"] == b"same-origin"


async def test_development_gets_no_hsts_and_docs_that_run() -> None:
    assert "Strict-Transport-Security" not in security_headers(production=False)
    docs = await answer_headers(production=False, path="/docs")
    assert b"content-security-policy" not in docs
    assert docs[b"x-content-type-options"] == b"nosniff"
    assert b"content-security-policy" in await answer_headers(production=True, path="/docs")
