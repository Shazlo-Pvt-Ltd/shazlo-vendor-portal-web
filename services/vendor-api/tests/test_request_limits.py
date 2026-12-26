"""What every answer and every request body has in common: a size limit that runs before
anything reads the body, and the security headers."""

import json
import logging
import re
import sys
import uuid
from collections.abc import AsyncIterator
from typing import Any

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from pydantic import BaseModel, ConfigDict
from shazlo_security.asgi import DEFAULT_BODY_BYTES, security_headers
from sqlalchemy import text
from sqlalchemy.exc import DBAPIError
from starlette.types import ASGIApp, Message, Receive, Scope, Send
from support import IDENTITY_ISSUER, JWKS_URL, Identity

from vendor_api.admin_app import create_admin_app
from vendor_api.app import DELIVERY_MAX_BYTES, create_seller_app
from vendor_api.core.errors import MAX_DETAILS
from vendor_api.core.logging import JsonFormatter
from vendor_api.core.settings import Settings
from vendor_api.db.session import create_engine
from vendor_api.openapi import build_openapi

PORTAL = "http://localhost:5174"
MODULE = "http://localhost:5193"
IMPORT = "/v1/vendor/products/import"
# Every operation that takes a body, from the documents themselves, so a new route is covered too.
BODY_OPERATIONS = [
    (surface, method.upper(), re.sub(r"{\w+_id}", str(uuid.UUID(int=0)), path))
    for surface in ("seller", "admin")
    for path, operations in json.loads(build_openapi(surface))["paths"].items()
    for method, operation in operations.items()
    if "requestBody" in operation and path != IMPORT  # it streams, under a limit of its own
]
CHUNK = 16_384


@pytest.fixture
def apps(settings: Settings, override: Any) -> dict[str, FastAPI]:
    both = override(settings, identity_jwks_url=JWKS_URL, identity_issuer=IDENTITY_ISSUER)
    return {
        "seller": create_seller_app(both, readiness_checks={}),
        "admin": create_admin_app(both, readiness_checks={}, identity_keys=Identity().client),
    }


def client_of(app: ASGIApp) -> httpx.AsyncClient:
    transport = httpx.ASGITransport(app=app, raise_app_exceptions=False)
    return httpx.AsyncClient(transport=transport, base_url="https://vendor-api.test")


def test_the_operations_with_a_body_were_found() -> None:
    assert ("seller", "POST", "/v1/auth/login") in BODY_OPERATIONS
    assert ("admin", "POST", "/v1/admin/reviews/bulk-approve") in BODY_OPERATIONS
    assert len(BODY_OPERATIONS) >= 30


@pytest.mark.parametrize("chunked", [False, True])
@pytest.mark.parametrize(("surface", "method", "path"), BODY_OPERATIONS)
async def test_a_large_body_is_refused_unread_on_every_route(
    apps: dict[str, FastAPI], surface: str, method: str, path: str, chunked: bool
) -> None:
    larger = ("/v1/auth/signup", "/v1/vendor/products", "/v1/vendor/store-details/delivery")
    limit = DELIVERY_MAX_BYTES if path.startswith(larger) else DEFAULT_BODY_BYTES
    origin = PORTAL if surface == "seller" else MODULE
    sent = 0
    sent_before_answer: list[int] = []

    async def chunks() -> AsyncIterator[bytes]:
        nonlocal sent
        for _ in range(100):
            sent += 1
            yield b" " * CHUNK

    async def watched(scope: Scope, receive: Receive, send: Send) -> None:
        async def watched_send(message: Message) -> None:
            sent_before_answer.append(sent)
            await send(message)

        await apps[surface](scope, receive, watched_send)

    body: Any = chunks() if chunked else b" " * (limit + 1)
    headers = {"Origin": origin, "Content-Type": "application/json"}  # and no token
    async with client_of(watched) as http:
        response = await http.request(method, path, content=body, headers=headers)
    assert response.status_code == 413
    error = response.json()["error"]
    assert error["code"] == "content_too_large"
    # Inside CORS and the request ID, so the front end can read it.
    assert response.headers["access-control-allow-origin"] == origin
    assert response.headers["X-Request-ID"] == error["request_id"]
    assert sent_before_answer[0] <= limit // CHUNK + 1


@pytest.mark.parametrize(
    ("path", "body"),
    [
        # The longest valid ones, every character as 4 bytes.
        (
            "/v1/vendor/store-details/delivery",
            {"mode": "own", "areas": {"places": ["\U00020000" * 200] * 200}},
        ),
        ("/v1/vendor/brand-profile", {"about": "\U00020000" * 4_000, "tagline": "x" * 2_000}),
    ],
)
async def test_the_longest_real_body_is_let_through(
    apps: dict[str, FastAPI], path: str, body: dict[str, Any]
) -> None:
    content = json.dumps(body, ensure_ascii=False).encode()
    headers = {"Content-Type": "application/json"}
    async with client_of(apps["seller"]) as http:
        response = await http.put(path, content=content, headers=headers)
    assert response.status_code in (401, 422)  # read, and refused for another reason


async def test_the_import_keeps_its_own_limit(apps: dict[str, FastAPI]) -> None:
    async with client_of(apps["seller"]) as http:
        response = await http.post(
            IMPORT, content=b"x" * (DELIVERY_MAX_BYTES * 2), headers={"Content-Type": "text/csv"}
        )
        assert response.status_code == 401  # not 413: the route decides, after the token
        # Only that path: anything else under it has a limit.
        other = await http.post(f"{IMPORT}/template", content=b"x" * (DELIVERY_MAX_BYTES + 1))
        assert other.status_code == 413


@pytest.mark.parametrize("chunked", [False, True])
@pytest.mark.parametrize("path", [IMPORT, "/v1/vendor/products/%69mport"])
@pytest.mark.parametrize("method", ["GET", "PUT", "PATCH", "DELETE"])
async def test_only_the_import_itself_is_exempt(
    apps: dict[str, FastAPI], method: str, path: str, chunked: bool
) -> None:
    """Another method on that path is a product route, with "import" as the product's ID."""

    async def chunks() -> AsyncIterator[bytes]:
        for _ in range(DELIVERY_MAX_BYTES // CHUNK + 1):
            yield b" " * CHUNK

    body: Any = chunks() if chunked else b" " * (DELIVERY_MAX_BYTES + 1)
    async with client_of(apps["seller"]) as http:
        response = await http.request(method, path, content=body)  # no token
    assert response.status_code == 413
    assert response.json()["error"]["code"] == "content_too_large"


def test_a_body_of_unknown_fields_gets_a_bounded_reply(settings: Settings) -> None:
    app = create_seller_app(settings, readiness_checks={})

    class Strict(BaseModel):
        model_config = ConfigDict(extra="forbid")

    @app.post("/strict")
    async def strict(body: Strict) -> None: ...

    response = TestClient(app).post("/strict", json={f"f{n}": 1 for n in range(5_000)})
    assert response.status_code == 422
    assert len(response.json()["error"]["details"]) == MAX_DETAILS


@pytest.mark.parametrize("env", ["test", "prod"])
def test_every_answer_carries_the_security_headers(settings: Settings, env: str) -> None:
    origins = ["https://vendors.shazlo.example"]
    app = create_seller_app(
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
        401: client.get("/v1/vendor/me"),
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
    response = TestClient(create_seller_app(settings, readiness_checks={})).get("/docs")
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
