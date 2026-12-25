"""What every answer and every request body has in common: a size limit that runs before
anything reads the body, and the security headers."""

import asyncio
import json
import logging
import sys
from collections.abc import AsyncIterator
from typing import Any

import httpx
import pytest
import uvicorn
from fastapi import FastAPI
from fastapi.testclient import TestClient
from pydantic import BaseModel, ConfigDict
from shazlo_security.asgi import DEFAULT_BODY_BYTES, BodyLimitMiddleware, security_headers
from sqlalchemy import text
from sqlalchemy.exc import DBAPIError
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from identity_api.app import create_app
from identity_api.core.errors import MAX_DETAILS
from identity_api.core.logging import JsonFormatter
from identity_api.core.settings import Settings
from identity_api.db.session import create_engine
from identity_api.openapi import build_openapi

ORIGIN = "http://localhost:5192"
# Every operation that takes a body, from the document itself, so a new route is covered too.
BODY_OPERATIONS = [
    (method.upper(), path.replace("{admin_id}", "00000000-0000-0000-0000-000000000000"))
    for path, operations in json.loads(build_openapi())["paths"].items()
    for method, operation in operations.items()
    if "requestBody" in operation
]


@pytest.fixture
def app(settings: Settings) -> FastAPI:
    return create_app(settings, readiness_checks={})


def client_of(app: ASGIApp) -> httpx.AsyncClient:
    transport = httpx.ASGITransport(app=app, raise_app_exceptions=False)
    return httpx.AsyncClient(transport=transport, base_url="https://identity.test")


def test_the_operations_with_a_body_were_found() -> None:
    assert ("POST", "/v1/auth/login") in BODY_OPERATIONS
    assert len(BODY_OPERATIONS) >= 6


@pytest.mark.parametrize("chunked", [False, True])
@pytest.mark.parametrize(("method", "path"), BODY_OPERATIONS)
async def test_a_large_body_is_refused_unread_on_every_route(
    app: FastAPI, method: str, path: str, chunked: bool
) -> None:
    sent = 0
    sent_before_answer: list[int] = []

    async def chunks() -> AsyncIterator[bytes]:
        nonlocal sent
        for _ in range(100):
            sent += 1
            yield b" " * 16_384

    async def watched(scope: Scope, receive: Receive, send: Send) -> None:
        async def watched_send(message: Message) -> None:
            sent_before_answer.append(sent)
            await send(message)

        await app(scope, receive, watched_send)

    body: Any = chunks() if chunked else b" " * (DEFAULT_BODY_BYTES + 1)
    headers = {"Origin": ORIGIN, "Content-Type": "application/json"}  # and no token
    async with client_of(watched) as http:
        response = await http.request(method, path, content=body, headers=headers)
    assert response.status_code == 413
    error = response.json()["error"]
    assert error["code"] == "content_too_large"
    # Inside CORS and the request ID, so the shell can read it.
    assert response.headers["access-control-allow-origin"] == ORIGIN
    assert response.headers["X-Request-ID"] == error["request_id"]
    assert sent_before_answer[0] <= DEFAULT_BODY_BYTES // 16_384 + 1


async def test_the_server_hangs_up_on_a_refused_body_that_keeps_coming(app: FastAPI) -> None:
    limited = BodyLimitMiddleware(app, linger_seconds=0.3)
    config = uvicorn.Config(limited, host="127.0.0.1", port=0, lifespan="off", log_config=None)
    server = uvicorn.Server(config)
    serving = asyncio.create_task(server.serve())
    try:
        async with asyncio.timeout(10):
            while not server.started:
                await asyncio.sleep(0.01)
            port = server.servers[0].sockets[0].getsockname()[1]
            reader, writer = await asyncio.open_connection("127.0.0.1", port)
            writer.write(
                b"POST /v1/auth/login HTTP/1.1\r\nHost: x\r\nContent-Length: 99999999\r\n\r\n"
            )
            head = await reader.readuntil(b"\r\n\r\n")
            assert head.startswith(b"HTTP/1.1 413")
            assert b"content_too_large" in await reader.readuntil(b"}}")
            with pytest.raises(ConnectionError):
                while True:
                    writer.write(b"x" * 1_000)
                    await writer.drain()
                    await asyncio.sleep(0.02)
            writer.close()
    finally:
        server.should_exit = True
        await serving


@pytest.mark.parametrize("framing", [b"Content-Length: 999999", b"Transfer-Encoding: chunked"])
async def test_the_server_hangs_up_on_a_preflight_that_announces_a_body(
    app: FastAPI, framing: bytes
) -> None:
    server = uvicorn.Server(
        uvicorn.Config(app, host="127.0.0.1", port=0, lifespan="off", log_config=None)
    )
    serving = asyncio.create_task(server.serve())
    try:
        async with asyncio.timeout(10):
            while not server.started:
                await asyncio.sleep(0.01)
            port = server.servers[0].sockets[0].getsockname()[1]
            reader, writer = await asyncio.open_connection("127.0.0.1", port)
            writer.write(
                b"OPTIONS /v1/auth/login HTTP/1.1\r\nHost: x\r\nOrigin: %b\r\n"
                b"Access-Control-Request-Method: POST\r\n%b\r\n\r\n" % (ORIGIN.encode(), framing)
            )
            answer = await reader.read()  # until the server closes, with nothing more sent
            assert answer.startswith(b"HTTP/1.1 200")
            assert b"connection: close" in answer.lower()
            writer.close()
    finally:
        server.should_exit = True
        await serving


def test_a_body_of_unknown_fields_gets_a_bounded_reply(settings: Settings) -> None:
    app = create_app(settings, readiness_checks={})

    class Strict(BaseModel):
        model_config = ConfigDict(extra="forbid")

    @app.post("/strict")
    async def strict(body: Strict) -> None: ...

    response = TestClient(app).post("/strict", json={f"f{n}": 1 for n in range(5_000)})
    assert response.status_code == 422
    assert len(response.json()["error"]["details"]) == MAX_DETAILS


@pytest.mark.parametrize("env", ["test", "prod"])
def test_every_answer_carries_the_security_headers(settings: Settings, env: str) -> None:
    origins = ["https://one.shazlo.example"]
    app = create_app(
        settings.model_copy(update={"env": env, "cors_allowed_origins": origins}),
        readiness_checks={},
    )

    @app.get("/boom")
    async def boom() -> None:
        raise RuntimeError("x")

    client = TestClient(app, raise_server_exceptions=False)
    large = b" " * (DEFAULT_BODY_BYTES + 1)
    answers = {
        200: client.get("/health"),
        401: client.get("/v1/me"),
        404: client.get("/nowhere"),
        413: client.post("/v1/auth/login", content=large),
        422: client.post("/v1/auth/login", json={}),
        500: client.get("/boom"),
    }
    expected = security_headers(production=env == "prod")
    assert ("Strict-Transport-Security" in expected) is (env == "prod")
    for status, response in answers.items():
        assert response.status_code == status
        for name, value in expected.items():
            assert response.headers.get_list(name) == [value], (status, name)


def test_the_docs_page_keeps_its_scripts_in_development(settings: Settings) -> None:
    response = TestClient(create_app(settings, readiness_checks={})).get("/docs")
    assert response.status_code == 200
    assert "Content-Security-Policy" not in response.headers
    assert response.headers["X-Content-Type-Options"] == "nosniff"


async def test_a_logged_database_error_quotes_no_row(migrated_db: str) -> None:
    engine = create_engine(migrated_db)
    insert = text("INSERT INTO leaky (email, hash) VALUES (:email, :hash)")
    logged = []
    try:
        async with engine.connect() as connection:
            await connection.execute(
                text(
                    "CREATE TEMP TABLE leaky (email text CONSTRAINT uq_leaky UNIQUE,"
                    " hash text CONSTRAINT ck_leaky CHECK (hash <> '$argon2id$bad'))"
                )
            )
            # Built here: a traceback shows the source lines it passes through.
            taken = {"email": "asha@example.test", "hash": "ok"}
            await connection.execute(insert, taken)
            for row in (taken, {"email": "asha@example.test", "hash": "$argon2id$bad"}):
                savepoint = await connection.begin_nested()
                try:
                    await connection.execute(insert, row)
                except DBAPIError:
                    record = logging.LogRecord(
                        "x", logging.ERROR, __file__, 1, "failed", None, sys.exc_info()
                    )
                    logged.append(JsonFormatter().format(record))
                await savepoint.rollback()
    finally:
        await engine.dispose()
    duplicate, failed_check = logged
    assert "uq_leaky" in duplicate
    assert "sqlstate=23505" in duplicate
    assert "ck_leaky" in failed_check
    for line in logged:
        assert "asha@example.test" not in line
        assert "argon2id" not in line
