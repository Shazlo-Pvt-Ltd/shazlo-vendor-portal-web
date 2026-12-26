import asyncio
import importlib
import json
import pkgutil
from typing import cast

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from pydantic import BaseModel
from shazlo_security.rate_limit import RateLimited, RateLimiterUnavailable

import identity_api
from identity_api.api import health
from identity_api.app import create_app
from identity_api.core.errors import ApiError
from identity_api.core.settings import Settings
from identity_api.services.auth import INVALID_REFRESH_TOKEN


async def _ok() -> None:
    return None


async def _fail() -> None:
    raise ConnectionError("down")


async def _hang() -> None:
    await asyncio.sleep(60)


def make_client(
    settings: Settings, checks: dict[str, health.ReadinessCheck] | None = None
) -> TestClient:
    app = create_app(settings, readiness_checks=checks if checks is not None else {"x": _ok})

    class Body(BaseModel):
        name: str

    @app.post("/echo")
    async def echo(body: Body) -> Body:
        return body

    @app.get("/boom")
    async def boom() -> None:
        raise RuntimeError("secret detail")

    return TestClient(app, raise_server_exceptions=False)


def test_health_is_ok_and_has_request_id(settings: Settings) -> None:
    response = make_client(settings).get("/health")
    assert response.status_code == 200
    assert response.json() == {"status": "ok"}
    assert len(response.headers["X-Request-ID"]) == 32


def test_incoming_request_id_is_echoed(settings: Settings) -> None:
    response = make_client(settings).get("/health", headers={"X-Request-ID": "trace-123"})
    assert response.headers["X-Request-ID"] == "trace-123"


def test_unsafe_request_id_is_replaced(settings: Settings) -> None:
    response = make_client(settings).get("/health", headers={"X-Request-ID": "bad id!"})
    assert response.headers["X-Request-ID"] != "bad id!"


@pytest.mark.parametrize(
    "value",
    [b"\xff\xfe", b"caf\xe9", b"a" * 65, b"", b"id with space", b"trace-123\n"],
    ids=["not-utf8", "latin-1", "too-long", "empty", "space", "trailing-newline"],
)
async def test_a_request_id_that_is_not_safe_ascii_is_replaced_not_a_500(
    settings: Settings, value: bytes
) -> None:
    """HTTP allows any byte from 0x80 up in a header value, and the server hands the bytes over
    as they came. Such an ID is replaced like any other unusable one; it never fails the request.

    httpx's ASGI transport passes the raw bytes on, as uvicorn does (the TestClient re-encodes
    them as UTF-8, which hides the problem).
    """
    app = create_app(settings, readiness_checks={"x": _ok})
    transport = httpx.ASGITransport(app=app, raise_app_exceptions=False)
    async with httpx.AsyncClient(transport=transport, base_url="http://identity.test") as client:
        response = await client.get("/health", headers=[(b"X-Request-ID", value)])
    assert response.status_code == 200
    assert len(response.headers["X-Request-ID"]) == 32
    assert response.headers["X-Request-ID"].encode() != value


def test_ready_ok_when_all_checks_pass(settings: Settings) -> None:
    response = make_client(settings, {"postgres": _ok, "redis": _ok}).get("/ready")
    assert response.status_code == 200
    assert response.json() == {"status": "ok", "checks": {"postgres": "ok", "redis": "ok"}}


def test_ready_503_when_a_dependency_fails(settings: Settings) -> None:
    response = make_client(settings, {"postgres": _ok, "redis": _fail}).get("/ready")
    assert response.status_code == 503
    assert response.json()["checks"] == {"postgres": "ok", "redis": "unavailable"}


def test_ready_503_when_a_dependency_hangs(
    settings: Settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(health, "CHECK_TIMEOUT_SECONDS", 0.05)
    response = make_client(settings, {"postgres": _hang}).get("/ready")
    assert response.status_code == 503


def test_ready_503_with_real_checks_when_nothing_is_listening(settings: Settings) -> None:
    unreachable = settings.model_copy(
        update={
            "database_url": "postgresql://u:p@127.0.0.1:1/db",
            "redis_url": "redis://127.0.0.1:1/0",
        }
    )
    response = TestClient(create_app(unreachable)).get("/ready")
    assert response.status_code == 503
    assert response.json()["checks"] == {"postgres": "unavailable", "redis": "unavailable"}


class CountingCheck:
    """A readiness check that counts its runs, and is slow enough that probes overlap it."""

    def __init__(self, fails: bool = False) -> None:
        self.runs = 0
        self.fails = fails

    async def __call__(self) -> None:
        self.runs += 1
        await asyncio.sleep(0.05)
        if self.fails:
            raise ConnectionError("down")


async def probe(
    settings: Settings, checks: dict[str, health.ReadinessCheck], times: int
) -> list[int]:
    app = create_app(settings, readiness_checks=checks)
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://identity.test") as client:
        responses = await asyncio.gather(*(client.get("/ready") for _ in range(times)))
    return [response.status_code for response in responses]


@pytest.mark.parametrize("fails", [False, True], ids=["ready", "not-ready"])
async def test_concurrent_probes_run_the_checks_once(settings: Settings, fails: bool) -> None:
    """/ready needs no sign-in, and each run of the real checks opens a new Postgres connection
    and a new Redis client: a burst of probes must not become a burst of connections (enough
    of them used up Postgres's max_connections). They wait for one run and share its answer."""
    postgres, redis = CountingCheck(fails=fails), CountingCheck()
    statuses = await probe(settings, {"postgres": postgres, "redis": redis}, 50)
    assert statuses == [503 if fails else 200] * 50
    assert (postgres.runs, redis.runs) == (1, 1)


async def test_the_checks_run_again_once_the_answer_is_stale(settings: Settings) -> None:
    clock = [1000.0]
    check = CountingCheck()
    app = create_app(settings, readiness_checks={})
    app.state.readiness = health.Readiness({"postgres": check}, clock=lambda: clock[0])
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://identity.test") as client:
        assert (await client.get("/ready")).status_code == 200
        clock[0] += health.CACHE_SECONDS - 0.01
        assert (await client.get("/ready")).status_code == 200
        assert check.runs == 1
        clock[0] += 0.01
        check.fails = True
        response = await client.get("/ready")
    # A dependency that went down shows within CACHE_SECONDS, not later.
    assert response.status_code == 503
    assert response.json()["checks"] == {"postgres": "unavailable"}
    assert check.runs == 2


async def test_a_probe_cancelled_mid_check_does_not_block_the_next_one(
    settings: Settings,
) -> None:
    check = CountingCheck()
    app = create_app(settings, readiness_checks={"postgres": check})
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://identity.test") as client:
        first = asyncio.create_task(client.get("/ready"))
        await asyncio.sleep(0.01)  # the first probe is inside the check
        first.cancel()
        with pytest.raises(asyncio.CancelledError):
            await first
        assert (await asyncio.wait_for(client.get("/ready"), 5)).status_code == 200
    assert check.runs == 2


def test_not_found_uses_error_shape(settings: Settings) -> None:
    response = make_client(settings).get("/nope")
    assert response.status_code == 404
    error = response.json()["error"]
    assert error["code"] == "not_found"
    assert error["request_id"] == response.headers["X-Request-ID"]


def test_validation_error_uses_error_shape(settings: Settings) -> None:
    response = make_client(settings).post("/echo", json={})
    assert response.status_code == 422
    error = response.json()["error"]
    assert error["code"] == "validation_error"
    assert error["details"][0]["loc"] == ["body", "name"]


@pytest.mark.parametrize(
    "body",
    [
        # Too long: the error's `input` is the password itself.
        {"email": "admin@shazlo.test", "password": "a secret passphrase " + "x" * 109},
        # No email: the error's `input` is the whole body, password included.
        {"password": "a secret passphrase"},
    ],
    ids=["too-long-password", "missing-email"],
)
def test_validation_errors_never_echo_what_was_sent(
    settings: Settings, body: dict[str, str]
) -> None:
    response = make_client(settings).post("/v1/auth/login", json=body)
    assert response.status_code == 422
    assert "a secret passphrase" not in response.text
    details = response.json()["error"]["details"]
    # Where and why are still there, only the value is not.
    assert details and all({"loc", "msg", "type"} <= set(d) and "input" not in d for d in details)


def test_a_fixed_error_raised_again_carries_only_its_own_traceback() -> None:
    raised: list[ApiError] = []
    for _ in range(3):
        try:
            raise INVALID_REFRESH_TOKEN
        except ApiError as error:
            raised.append(error)
    depths = []
    for caught in raised:
        depth, entry = 0, caught.__traceback__
        while entry is not None:
            depth, entry = depth + 1, entry.tb_next
        depths.append(depth)
    assert depths == [1, 1, 1]
    assert {(e.status_code, e.code, e.message) for e in raised} == {
        (401, "invalid_refresh_token", "Invalid or expired refresh token")
    }
    # Still readable without raising it, for comparisons.
    assert INVALID_REFRESH_TOKEN.code == "invalid_refresh_token"


def test_no_module_keeps_an_api_error_object_to_raise() -> None:
    """A module-level ApiError instance is one object that every request raising it shares:
    each raise adds its frames to that object's traceback. Errors that are always the same are
    made with `fixed_error`, which raises a new exception each time."""
    shared = []
    for module in pkgutil.walk_packages(identity_api.__path__, "identity_api."):
        # main builds the app from the environment; migrations run Alembic when imported.
        if module.name == "identity_api.main" or module.name.startswith("identity_api.migrations"):
            continue
        for name, value in vars(importlib.import_module(module.name)).items():
            if isinstance(value, ApiError):
                shared.append(f"{module.name}.{name}")
    assert shared == []


def test_unhandled_error_is_hidden_but_traceable(settings: Settings) -> None:
    response = make_client(settings).get("/boom")
    assert response.status_code == 500
    assert response.json()["error"]["message"] == "Internal server error"
    assert "secret detail" not in response.text
    assert response.headers["X-Request-ID"] == response.json()["error"]["request_id"]


def test_docs_served_outside_prod_only(settings: Settings) -> None:
    assert make_client(settings).get("/docs").status_code == 200
    origins = ["https://one.shazlo.example"]
    prod = make_client(settings.model_copy(update={"env": "prod", "cors_allowed_origins": origins}))
    assert prod.get("/docs").status_code == 404
    assert prod.get("/openapi.json").status_code == 404


def test_cors_allows_only_configured_origins(settings: Settings) -> None:
    client = make_client(settings)
    allowed = client.get("/health", headers={"Origin": "http://localhost:5192"})
    assert allowed.headers["access-control-allow-origin"] == "http://localhost:5192"
    assert allowed.headers["access-control-allow-credentials"] == "true"
    denied = client.get("/health", headers={"Origin": "https://evil.example"})
    assert "access-control-allow-origin" not in denied.headers


def test_cors_exposes_request_id_and_retry_after(settings: Settings) -> None:
    # Neither is CORS-safelisted, so the shell on its own origin reads them only if exposed: the
    # request ID to quote to support, and how long a 429 asks it to wait.
    response = make_client(settings).get("/health", headers={"Origin": "http://localhost:5192"})
    exposed = {
        h.strip().lower() for h in response.headers["access-control-expose-headers"].split(",")
    }
    assert {"x-request-id", "retry-after"} <= exposed


def test_logs_are_json_with_request_id(
    settings: Settings, capsys: pytest.CaptureFixture[str]
) -> None:
    make_client(settings).get("/health", headers={"X-Request-ID": "log-me"})
    lines = [json.loads(line) for line in capsys.readouterr().out.splitlines() if line]
    access = next(line for line in lines if line["logger"] == "identity_api.access")
    assert access["request_id"] == "log-me"
    assert access["path"] == "/health"
    assert access["status"] == 200


def test_rate_limited_is_a_429_with_retry_after(settings: Settings) -> None:
    client = make_client(settings)

    async def limited() -> None:
        raise RateLimited(42)

    cast(FastAPI, client.app).add_api_route("/limited", limited)

    response = client.get("/limited")
    assert response.status_code == 429
    assert response.headers["Retry-After"] == "42"
    assert response.headers["Cache-Control"] == "no-store"
    assert response.json()["error"]["code"] == "rate_limited"
    assert len(response.headers["X-Request-ID"]) == 32


def test_rate_limiter_unavailable_is_a_503(settings: Settings) -> None:
    client = make_client(settings)

    async def unavailable() -> None:
        raise RateLimiterUnavailable("login")

    cast(FastAPI, client.app).add_api_route("/unavailable", unavailable)

    response = client.get("/unavailable")
    assert response.status_code == 503
    assert response.json()["error"]["code"] == "rate_limiter_unavailable"
    assert "login" not in response.text
