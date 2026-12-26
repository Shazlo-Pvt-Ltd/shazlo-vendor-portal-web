"""What vendor-api's two signed HTTP clients share: the publisher (events) and the command client
(`core_client.py`). Signing itself is `shazlo_security.signing`."""

import http.cookiejar
from collections.abc import Generator
from typing import Any

import httpx
from shazlo_security.signing import RequestSigner


class NoCookies(http.cookiejar.CookiePolicy):
    """Refuses every cookie the other side sets and sends none: `httpx.AsyncClient` keeps cookies
    between requests by default, and a `Set-Cookie` must not become a credential on later ones."""

    netscape = True
    rfc2965 = False
    hide_cookie2 = False

    def set_ok(self, cookie: http.cookiejar.Cookie, request: Any) -> bool:
        return False

    def return_ok(self, cookie: http.cookiejar.Cookie, request: Any) -> bool:
        return False

    def domain_return_ok(self, domain: str, request: Any) -> bool:
        return False

    def path_return_ok(self, path: str, request: Any) -> bool:
        return False


class Signed(httpx.Auth):
    """Signs each request as built, so what is signed is the method, path, query and body that
    are sent."""

    requires_request_body = True

    def __init__(self, signer: RequestSigner) -> None:
        self._signer = signer

    def auth_flow(self, request: httpx.Request) -> Generator[httpx.Request, httpx.Response, None]:
        request.headers.update(
            self._signer.headers(request.method, request.url.raw_path, request.content)
        )
        yield request


async def read_capped(response: httpx.Response, limit: int) -> bytes | None:
    """The whole body, or None when it is longer than `limit` (reading stops there)."""
    received = bytearray()
    async for chunk in response.aiter_bytes():
        received += chunk
        if len(received) > limit:
            return None
    return bytes(received)
