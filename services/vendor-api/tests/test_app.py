import asyncio
import json

import httpx
import pytest
from fastapi.testclient import TestClient
from pydantic import BaseModel

from vendor_api.api import health
from vendor_api.app import create_seller_app
from vendor_api.core.settings import Settings


async def _ok() -> None:
    return None


async def _fail() -> None:
    raise ConnectionError("down")


async def _hang() -> None:
    await asyncio.sleep(60)


def make_client(
    settings: Settings, checks: dict[str, health.ReadinessCheck] | None = None
) -> TestClient:
    app = create_seller_app(settings, readiness_checks=checks if checks is not None else {"x": _ok})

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
    app = create_seller_app(settings, readiness_checks={"x": _ok})
    transport = httpx.ASGITransport(app=app, raise_app_exceptions=False)
    async with httpx.AsyncClient(transport=transport, base_url="http://vendor-api.test") as client:
        response = await client.get("/health", headers=[(b"X-Request-ID", value)])
    assert response.status_code == 200
    assert len(response.headers["X-Request-ID"]) == 32
    assert response.headers["X-Request-ID"].encode() != value


def test_ready_ok_when_all_checks_pass(settings: Settings) -> None:
    response = make_client(settings, {"postgres": _ok, "redis": _ok}).get("/ready")
    assert response.status_code == 200
    body = response.json()
    assert (body["status"], body["checks"]) == ("ok", {"postgres": "ok", "redis": "ok"})


def test_ready_does_not_ask_for_the_outbox_while_postgres_is_failing(
    settings: Settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    async def never(request: object) -> None:
        raise AssertionError("the outbox counts need the database")

    monkeypatch.setattr(health, "_outbox", never)
    response = make_client(settings, {"postgres": _fail, "redis": _ok}).get("/ready")
    assert response.status_code == 503
    assert response.json()["outbox"] is None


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


class CountedChecks:
    """Readiness checks (and outbox counts) that count how often they ran and take a moment."""

    def __init__(self, monkeypatch: pytest.MonkeyPatch, fail: bool = False) -> None:
        self.runs: dict[str, int] = {"postgres": 0, "redis": 0, "outbox": 0}
        self.fail = fail
        monkeypatch.setattr(health, "_outbox", self.outbox)

    def check(self, name: str) -> health.ReadinessCheck:
        async def run() -> None:
            self.runs[name] += 1
            await asyncio.sleep(0.05)
            if self.fail:
                raise ConnectionError("down")

        return run

    async def outbox(self, request: object) -> None:
        self.runs["outbox"] += 1

    def app(self, settings: Settings) -> httpx.AsyncClient:
        self.served = create_seller_app(
            settings, readiness_checks={name: self.check(name) for name in ("postgres", "redis")}
        )
        transport = httpx.ASGITransport(app=self.served)
        return httpx.AsyncClient(transport=transport, base_url="http://vendor-api.test")


@pytest.mark.parametrize("fail", [False, True], ids=["ready", "not-ready"])
async def test_concurrent_probes_share_one_round_of_checks(
    settings: Settings, monkeypatch: pytest.MonkeyPatch, fail: bool
) -> None:
    # /ready needs no token, and each round opens connections of its own: a burst of probes must
    # not open a connection per request (nor hammer a database that is already failing).
    checks = CountedChecks(monkeypatch, fail=fail)
    async with checks.app(settings) as client:
        answers = await asyncio.gather(*(client.get("/ready") for _ in range(20)))
        assert {answer.status_code for answer in answers} == {503 if fail else 200}
        assert checks.runs["postgres"] == checks.runs["redis"] == 1
        assert checks.runs["outbox"] == (0 if fail else 1)
        # The answer is kept for a moment: a probe right after gets it too.
        again = await client.get("/ready")
        assert again.json() == answers[0].json()
        assert checks.runs["postgres"] == 1


async def test_after_a_moment_ready_checks_again(
    settings: Settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    now = [1000.0]
    monkeypatch.setattr(health, "monotonic", lambda: now[0])
    checks = CountedChecks(monkeypatch)
    async with checks.app(settings) as client:
        await client.get("/ready")
        now[0] += health.READY_CACHE_SECONDS - 0.1
        await client.get("/ready")
        assert checks.runs["postgres"] == 1
        now[0] += 0.2
        await client.get("/ready")
        assert checks.runs["postgres"] == 2


async def test_a_probe_cut_off_mid_round_does_not_hold_up_the_next(
    settings: Settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    started = asyncio.Event()

    async def hang() -> None:
        started.set()
        await asyncio.sleep(60)

    checks = CountedChecks(monkeypatch)
    async with checks.app(settings) as client:
        checks.served.state.readiness_checks = {"postgres": hang}
        probe = asyncio.create_task(client.get("/ready"))
        await started.wait()
        probe.cancel()  # the client went away while the round held the lock
        with pytest.raises(asyncio.CancelledError):
            await probe
        checks.served.state.readiness_checks = {"postgres": checks.check("postgres")}
        async with asyncio.timeout(1):
            assert (await client.get("/ready")).status_code == 200


def test_ready_503_with_real_checks_when_nothing_is_listening(settings: Settings) -> None:
    unreachable = settings.model_copy(
        update={
            "database_url": "postgresql://u:p@127.0.0.1:1/db",
            "redis_url": "redis://127.0.0.1:1/0",
        }
    )
    response = TestClient(create_seller_app(unreachable)).get("/ready")
    assert response.status_code == 503
    assert response.json()["checks"] == {"postgres": "unavailable", "redis": "unavailable"}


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


def test_unhandled_error_is_hidden_but_traceable(settings: Settings) -> None:
    response = make_client(settings).get("/boom")
    assert response.status_code == 500
    assert response.json()["error"]["message"] == "Internal server error"
    assert "secret detail" not in response.text
    assert response.headers["X-Request-ID"] == response.json()["error"]["request_id"]


def test_docs_served_outside_prod_only(settings: Settings) -> None:
    assert make_client(settings).get("/docs").status_code == 200
    origins = ["https://vendors.shazlo.example"]
    prod = make_client(settings.model_copy(update={"env": "prod", "cors_allowed_origins": origins}))
    assert prod.get("/docs").status_code == 404
    assert prod.get("/openapi.json").status_code == 404


def test_cors_allows_only_configured_origins(settings: Settings) -> None:
    client = make_client(settings)
    allowed = client.get("/health", headers={"Origin": "http://localhost:5174"})
    assert allowed.headers["access-control-allow-origin"] == "http://localhost:5174"
    assert allowed.headers["access-control-allow-credentials"] == "true"
    denied = client.get("/health", headers={"Origin": "https://evil.example"})
    assert "access-control-allow-origin" not in denied.headers


def test_cors_exposes_request_id_and_retry_after(settings: Settings) -> None:
    # Neither is CORS-safelisted, so a browser page on an allowed origin reads them only if exposed.
    response = make_client(settings).get("/health", headers={"Origin": "http://localhost:5174"})
    exposed = {
        h.strip().lower() for h in response.headers["access-control-expose-headers"].split(",")
    }
    assert {"x-request-id", "retry-after"} <= exposed


def test_logs_are_json_with_request_id(
    settings: Settings, capsys: pytest.CaptureFixture[str]
) -> None:
    make_client(settings).get("/health", headers={"X-Request-ID": "log-me"})
    lines = [json.loads(line) for line in capsys.readouterr().out.splitlines() if line]
    access = next(line for line in lines if line["logger"] == "vendor_api.access")
    assert access["request_id"] == "log-me"
    assert access["path"] == "/health"
    assert access["status"] == 200


def test_validation_errors_never_echo_what_was_sent(settings: Settings) -> None:
    secret = "correct horse battery staple"  # noqa: S105
    client = make_client(settings)
    # A model-level failure: pydantic's `input` would be the whole body.
    response = client.post("/echo", json={"name": 5, "password": secret})
    assert response.status_code == 422
    assert secret not in response.text
    assert all("input" not in detail for detail in response.json()["error"]["details"])
