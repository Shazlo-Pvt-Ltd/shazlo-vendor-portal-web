"""The server must not rewrite the client address from `X-Forwarded-For` (issue #379).

uvicorn does that by default for a loopback peer, or for any peer in `FORWARDED_ALLOW_IPS`, before
the app sees the request. `TRUSTED_PROXIES` must be the only trust decision, so every command that
starts this service passes `--no-proxy-headers`."""

import asyncio
import json
import re
import socket
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager
from pathlib import Path

import httpx
import pytest
import uvicorn
from fakeredis import FakeAsyncRedis
from fastapi import FastAPI, Request
from uvicorn.main import main as uvicorn_cli

from vendor_api.admin_app import create_admin_app
from vendor_api.api.deps import get_client_ip
from vendor_api.app import create_seller_app
from vendor_api.core.settings import Settings

ROOT = Path(__file__).resolve().parents[3]


def start_commands() -> list[list[str]]:
    """The uvicorn commands of this service: the image's `CMD`, then docker compose's overrides."""
    dockerfile = (ROOT / "services/vendor-api/Dockerfile").read_text(encoding="utf-8")
    compose = (ROOT / "docker-compose.yml").read_text(encoding="utf-8")
    arrays = re.findall(r"^CMD (\[.*\])\s*$", dockerfile, re.MULTILINE)
    arrays += re.findall(r"^\s*command: (\[.*\])\s*$", compose, re.MULTILINE)
    commands = [json.loads(array) for array in arrays]
    return [
        command
        for command in commands
        if command[0] == "uvicorn" and command[1].startswith("vendor_api.")
    ]


def proxy_headers(command: list[str]) -> bool:
    """What uvicorn's own command line parser makes of `command`."""
    return bool(uvicorn_cli.make_context("uvicorn", command[1:]).params["proxy_headers"])


@asynccontextmanager
async def running(app: FastAPI, *, proxy_headers: bool) -> AsyncIterator[str]:
    """`app` behind a real uvicorn server on a loopback port; yields its base URL."""
    listener = socket.socket()
    listener.bind(("127.0.0.1", 0))
    config = uvicorn.Config(app, proxy_headers=proxy_headers, lifespan="off", log_config=None)
    server = uvicorn.Server(config)
    serving = asyncio.create_task(server.serve(sockets=[listener]))
    try:
        async with asyncio.timeout(10):
            while not server.started:
                assert not serving.done(), "uvicorn stopped before it started"
                await asyncio.sleep(0.01)
        yield f"http://127.0.0.1:{listener.getsockname()[1]}"
    finally:
        server.should_exit = True
        await serving
        listener.close()


async def client_seen(app: FastAPI, *, proxy_headers: bool) -> str:
    """The client address the app is handed when a loopback peer sends a forged `X-Forwarded-For`.

    This is what `get_client_ip` starts from; the admin app has no per-IP rule of its own."""

    @app.get("/test-client-ip")
    async def test_client_ip(request: Request) -> str:
        assert request.client is not None
        return request.client.host

    async with (
        running(app, proxy_headers=proxy_headers) as url,
        httpx.AsyncClient(base_url=url, trust_env=False) as http,
    ):
        response = await http.get("/test-client-ip", headers={"X-Forwarded-For": "203.0.113.9"})
    assert response.status_code == 200
    return str(response.json())


def test_the_image_and_compose_start_without_uvicorns_proxy_headers() -> None:
    commands = start_commands()
    assert {command[1] for command in commands} == {
        "vendor_api.main:app",
        "vendor_api.admin_main:app",
        "vendor_api.events_main:app",
    }
    assert [proxy_headers(command) for command in commands] == [False] * len(commands)


# `*` is the worst case: uvicorn would then take the left-most entry from any peer.
@pytest.mark.parametrize("allow_ips", [None, "*"])
@pytest.mark.parametrize("target", ["vendor_api.main:app", "vendor_api.admin_main:app"])
async def test_a_forged_forwarded_header_from_a_loopback_peer_is_ignored(
    target: str,
    allow_ips: str | None,
    settings: Settings,
    override: Callable[..., Settings],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    if allow_ips is None:
        monkeypatch.delenv("FORWARDED_ALLOW_IPS", raising=False)
    else:
        monkeypatch.setenv("FORWARDED_ALLOW_IPS", allow_ips)

    def build() -> FastAPI:
        untrusting = override(
            settings,
            trusted_proxies=[],
            identity_jwks_url="https://identity.test/.well-known/jwks.json",
            identity_issuer="https://identity.test",
        )
        create = create_admin_app if "admin_main" in target else create_seller_app
        return create(untrusting, readiness_checks={}, redis=FakeAsyncRedis())

    command = next(command for command in start_commands() if command[1] == target)
    assert await client_seen(build(), proxy_headers=proxy_headers(command)) == "127.0.0.1"
    # With uvicorn's default the header is believed, so the check above can fail.
    assert await client_seen(build(), proxy_headers=True) == "203.0.113.9"


async def test_a_trusted_proxys_forwarded_header_is_still_read_from_the_right(
    settings: Settings, override: Callable[..., Settings], monkeypatch: pytest.MonkeyPatch
) -> None:
    """The flag must not turn `TRUSTED_PROXIES` off. The proxy appends the address it saw; what
    the client wrote left of it is not believed (uvicorn's own handling, with `*`, would)."""
    monkeypatch.setenv("FORWARDED_ALLOW_IPS", "*")
    trusting = override(settings, trusted_proxies=["127.0.0.1/32"])
    app = create_seller_app(trusting, readiness_checks={}, redis=FakeAsyncRedis())

    @app.get("/test-rate-limit-ip")
    async def test_rate_limit_ip(request: Request) -> str:
        return get_client_ip(request)

    flag = proxy_headers(
        next(command for command in start_commands() if command[1] == "vendor_api.main:app")
    )
    async with (
        running(app, proxy_headers=flag) as url,
        httpx.AsyncClient(base_url=url, trust_env=False) as http,
    ):
        response = await http.get(
            "/test-rate-limit-ip", headers={"X-Forwarded-For": "198.51.100.1, 203.0.113.9"}
        )
    assert response.json() == "203.0.113.9"
