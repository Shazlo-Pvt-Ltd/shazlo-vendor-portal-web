"""Origin checks on the endpoints the refresh cookie alone authenticates (CSRF).

The auth service is replaced by a recorder, so these run without Postgres and show whether a
request got past the check at all.
"""

from collections.abc import AsyncIterator, Callable

import httpx
import pytest
from fakeredis import FakeAsyncRedis
from redis.exceptions import ConnectionError as RedisConnectionError
from sqlalchemy.ext.asyncio import AsyncSession

from identity_api.api.auth import COOKIE_NAME, HOST_COOKIE_NAME
from identity_api.app import create_app
from identity_api.core.settings import Settings
from identity_api.services.auth import INVALID_REFRESH_TOKEN, AuthSession

ORIGIN = "https://shell.test"
TOKEN = "a-refresh-token"


class RecordingAuth:
    """Stands in for AuthService on the cookie endpoints and records what reached it."""

    def __init__(self) -> None:
        self.calls: list[tuple[str, str]] = []
        self.redis_down = False

    async def logout(self, token: str) -> None:
        self.calls.append(("logout", token))
        if self.redis_down:
            raise RedisConnectionError("redis is down")

    async def family_of(self, token: str) -> str | None:
        # The refresh rate limit looks up the family; none is known here.
        return None

    async def refresh(self, db: AsyncSession, token: str) -> AuthSession:
        self.calls.append(("refresh", token))
        if self.redis_down:
            raise RedisConnectionError("redis is down")
        raise INVALID_REFRESH_TOKEN


@pytest.fixture
def api_settings(settings: Settings, override: Callable[..., Settings]) -> Settings:
    # SameSite=None is the setting under which a cross-site request carries the cookie.
    return override(settings, cors_allowed_origins=[ORIGIN], cookie_samesite="none")


@pytest.fixture
def auth() -> RecordingAuth:
    return RecordingAuth()


@pytest.fixture
async def client(api_settings: Settings, auth: RecordingAuth) -> AsyncIterator[httpx.AsyncClient]:
    redis = FakeAsyncRedis()
    app = create_app(api_settings, readiness_checks={}, redis=redis)
    app.state.auth = auth
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="https://identity.test") as http:
        yield http
    await redis.aclose()


def with_cookie(headers: dict[str, str]) -> dict[str, str]:
    return {**headers, "Cookie": f"__Host-identity_refresh={TOKEN}"}


@pytest.mark.parametrize("path", ["/v1/auth/refresh", "/v1/auth/logout"])
@pytest.mark.parametrize(
    "headers",
    [
        {"Origin": "https://evil.test"},
        {"Origin": "https://shell.test.evil.test"},
        {"Origin": "null"},
        {"Referer": "https://evil.test/page"},
        {"Referer": "https://shell.test@evil.test/page"},
        {"Origin": "https://evil.test", "Referer": f"{ORIGIN}/app"},
        {},
    ],
    ids=[
        "foreign-origin",
        "lookalike-origin",
        "null-origin",
        "foreign-referer",
        "referer-with-userinfo",
        "origin-wins-over-referer",
        "no-origin-or-referer",
    ],
)
async def test_cookie_endpoints_refuse_other_origins(
    client: httpx.AsyncClient, auth: RecordingAuth, path: str, headers: dict[str, str]
) -> None:
    response = await client.post(path, headers=with_cookie(headers))
    assert response.status_code == 403
    assert response.json()["error"]["code"] == "origin_not_allowed"
    # Refused before the endpoint ran: no session was touched and the cookie is not cleared.
    assert auth.calls == []
    assert "set-cookie" not in response.headers


@pytest.mark.parametrize(
    "headers",
    [
        {"Origin": ORIGIN},
        {"Origin": "HTTPS://Shell.Test/"},
        {"Referer": f"{ORIGIN}/vendors?page=2"},
    ],
    ids=["origin", "origin-case-and-slash", "referer-fallback"],
)
async def test_logout_from_the_shell_is_allowed(
    client: httpx.AsyncClient, auth: RecordingAuth, headers: dict[str, str]
) -> None:
    response = await client.post("/v1/auth/logout", headers=with_cookie(headers))
    assert response.status_code == 204
    assert auth.calls == [("logout", TOKEN)]


async def test_refresh_from_the_shell_passes_the_origin_check(
    client: httpx.AsyncClient, auth: RecordingAuth
) -> None:
    response = await client.post("/v1/auth/refresh", headers=with_cookie({"Origin": ORIGIN}))
    # The recorder rejects the token, so this fails later, as a token error.
    assert response.status_code == 401
    assert response.json()["error"]["code"] == "invalid_refresh_token"
    assert auth.calls == [("refresh", TOKEN)]


def cookie_cleared(response: httpx.Response) -> bool:
    return any(
        header.startswith("__Host-identity_refresh=") and "Max-Age=0" in header
        for header in response.headers.get_list("set-cookie")
    )


async def test_refresh_with_redis_down_is_a_503_and_keeps_the_cookie(
    client: httpx.AsyncClient, auth: RecordingAuth
) -> None:
    """The token may be good: Redis is down, so it cannot be checked. A 500 told the shell
    nothing; 503 is a retry, and the browser keeps the cookie for it."""
    auth.redis_down = True
    response = await client.post("/v1/auth/refresh", headers=with_cookie({"Origin": ORIGIN}))
    assert response.status_code == 503
    assert response.json()["error"]["code"] == "service_unavailable"
    assert response.headers["cache-control"] == "no-store"
    assert "set-cookie" not in response.headers


async def test_logout_with_redis_down_is_a_503_and_still_clears_the_cookie(
    client: httpx.AsyncClient, auth: RecordingAuth
) -> None:
    """The browser forgets the session either way; the 503 says the server could not end it."""
    auth.redis_down = True
    response = await client.post("/v1/auth/logout", headers=with_cookie({"Origin": ORIGIN}))
    assert response.status_code == 503
    assert response.json()["error"]["code"] == "service_unavailable"
    assert response.headers["cache-control"] == "no-store"
    assert cookie_cleared(response)
    assert auth.calls == [("logout", TOKEN)]


# --- The cookie's name --------------------------------------------------------------------


@pytest.mark.parametrize("path", ["/v1/auth/refresh", "/v1/auth/logout"])
async def test_a_plain_named_cookie_is_ignored_and_expired_when_cookies_are_secure(
    client: httpx.AsyncClient, auth: RecordingAuth, path: str
) -> None:
    """Another host under the same parent domain can set the plain name, never the `__Host-` one."""
    alone = {"Origin": ORIGIN, "Cookie": f"{COOKIE_NAME}=planted"}
    both = {"Origin": ORIGIN, "Cookie": f"{HOST_COOKIE_NAME}={TOKEN}; {COOKIE_NAME}=planted"}
    response = await client.post(path, headers=alone)
    assert response.status_code == (401 if path.endswith("refresh") else 204)
    assert auth.calls == []
    await client.post(path, headers=both)
    assert auth.calls == [(path.rsplit("/", 1)[1], TOKEN)]

    # Browsers ignore a deletion whose attributes the name does not allow.
    host, plain = response.headers.get_list("set-cookie")
    assert host.startswith(f'{HOST_COOKIE_NAME}=""; ')
    assert {"Max-Age=0", "Path=/", "Secure"} <= set(host.split("; "))
    assert plain.startswith(f'{COOKIE_NAME}=""; ')
    assert {"Max-Age=0", "Path=/v1/auth"} <= set(plain.split("; "))
    assert "domain" not in f"{host}{plain}".lower()


@pytest.mark.parametrize("path", ["/v1/auth/refresh", "/v1/auth/logout"])
@pytest.mark.parametrize("space", [b"\xa0", b"\x85"], ids=["a0", "85"])
async def test_a_name_that_only_resembles_the_host_cookie_is_ignored(
    client: httpx.AsyncClient, auth: RecordingAuth, path: str, space: bytes
) -> None:
    """Browsers see no `__Host-` prefix in such a name, so another host may have set it."""
    real = f"{HOST_COOKIE_NAME}={TOKEN}".encode()
    planted = space + f"{HOST_COOKIE_NAME}=planted".encode()
    origin = (b"Origin", ORIGIN.encode())
    response = await client.post(path, headers=[origin, (b"Cookie", planted)])
    assert response.status_code == (401 if path.endswith("refresh") else 204)
    assert auth.calls == []
    for cookies in (real + b"; " + planted, planted + b"; " + real):
        auth.calls.clear()
        await client.post(path, headers=[origin, (b"Cookie", cookies)])
        assert auth.calls == [(path.rsplit("/", 1)[1], TOKEN)]


async def test_without_secure_cookies_the_plain_name_is_used(
    api_settings: Settings, auth: RecordingAuth, override: Callable[..., Settings]
) -> None:
    """Local http: browsers refuse the `__Host-` prefix without Secure."""
    settings = override(api_settings, cookie_secure=False, cookie_samesite="strict")
    redis = FakeAsyncRedis()
    app = create_app(settings, readiness_checks={}, redis=redis)
    app.state.auth = auth
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://localhost"
    ) as http:
        response = await http.post(
            "/v1/auth/logout", headers={"Origin": ORIGIN, "Cookie": f"{COOKIE_NAME}={TOKEN}"}
        )
    await redis.aclose()
    assert auth.calls == [("logout", TOKEN)]
    (cleared,) = response.headers.get_list("set-cookie")
    assert cleared.startswith(f'{COOKIE_NAME}=""; ')
    assert {"Max-Age=0", "Path=/v1/auth"} <= set(cleared.split("; "))
    assert "Secure" not in cleared
