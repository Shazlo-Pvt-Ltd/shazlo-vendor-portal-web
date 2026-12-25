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

from identity_api.api.deps import get_client_ip
from identity_api.app import create_app
from identity_api.core.settings import Settings

ROOT = Path(__file__).resolve().parents[3]


def start_commands() -> list[list[str]]:
    """The uvicorn commands of this service: the image's `CMD`, then docker compose's overrides."""
    dockerfile = (ROOT / "services/identity-api/Dockerfile").read_text(encoding="utf-8")
    compose = (ROOT / "docker-compose.yml").read_text(encoding="utf-8")
    arrays = re.findall(r"^CMD (\[.*\])\s*$", dockerfile, re.MULTILINE)
    arrays += re.findall(r"^\s*command: (\[.*\])\s*$", compose, re.MULTILINE)
    commands = [json.loads(array) for array in arrays]
    return [
        command
        for command in commands
        if command[0] == "uvicorn" and command[1].startswith("identity_api.")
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


async def client_seen(app: FastAPI, *, proxy_headers: bool, forwarded: str = "203.0.113.9") -> str:
    """The client IP the app sees when a loopback peer sends this `X-Forwarded-For`."""

    @app.get("/test-client-ip")
    async def test_client_ip(request: Request) -> str:
        return get_client_ip(request)

    async with (
        running(app, proxy_headers=proxy_headers) as url,
        httpx.AsyncClient(base_url=url, trust_env=False) as http,
    ):
        response = await http.get("/test-client-ip", headers={"X-Forwarded-For": forwarded})
    assert response.status_code == 200
    return str(response.json())


def test_the_image_starts_without_uvicorns_proxy_headers() -> None:
    commands = start_commands()
    assert commands, "no uvicorn start command found"
    assert [proxy_headers(command) for command in commands] == [False] * len(commands)


# `*` is the worst case: uvicorn would then take the left-most entry from any peer.
@pytest.mark.parametrize("allow_ips", [None, "*"])
async def test_a_forged_forwarded_header_from_a_loopback_peer_is_ignored(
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
        untrusting = override(settings, trusted_proxies=[])
        return create_app(untrusting, readiness_checks={}, redis=FakeAsyncRedis())

    flag = proxy_headers(start_commands()[0])
    assert await client_seen(build(), proxy_headers=flag) == "127.0.0.1"
    # With uvicorn's default the header is believed, so the check above can fail.
    assert await client_seen(build(), proxy_headers=True) == "203.0.113.9"


async def test_a_trusted_proxys_forwarded_header_is_still_read_from_the_right(
    settings: Settings, override: Callable[..., Settings], monkeypatch: pytest.MonkeyPatch
) -> None:
    """The flag must not turn `TRUSTED_PROXIES` off. The proxy appends the address it saw; what
    the client wrote left of it is not believed (uvicorn's own handling, with `*`, would)."""
    monkeypatch.setenv("FORWARDED_ALLOW_IPS", "*")
    trusting = override(settings, trusted_proxies=["127.0.0.1/32"])
    app = create_app(trusting, readiness_checks={}, redis=FakeAsyncRedis())
    flag = proxy_headers(start_commands()[0])
    seen = await client_seen(app, proxy_headers=flag, forwarded="198.51.100.1, 203.0.113.9")
    assert seen == "203.0.113.9"
