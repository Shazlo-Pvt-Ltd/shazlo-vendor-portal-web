import asyncio
import logging
import time
from collections.abc import Awaitable, Callable
from typing import cast

import asyncpg
from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse
from redis.asyncio import Redis

from identity_api.core.settings import Settings
from identity_api.db.session import libpq_url

logger = logging.getLogger(__name__)

CHECK_TIMEOUT_SECONDS = 2.0
# How long one run of the checks answers /ready. Probes need no sign-in, and every run opens a
# new Postgres connection and a new Redis client, so a burst of probes (or anyone with the URL)
# could use up Postgres's max_connections. A dependency that goes down shows within this time.
CACHE_SECONDS = 1.0

# Whether the login has rights on the server beyond this database, itself or through a role it is
# a member of (it can become that role). The session user counts too: a login set to start as
# another role can go back to its own.
SERVER_RIGHTS_SQL = """
SELECT EXISTS (
    SELECT FROM pg_roles r
    WHERE (
        r.rolsuper OR r.rolcreaterole OR r.rolcreatedb OR r.rolbypassrls OR r.rolreplication
        OR r.rolname IN (
            'pg_execute_server_program', 'pg_read_server_files', 'pg_write_server_files'
        )
    )
    AND (pg_has_role(session_user, r.oid, 'MEMBER') OR pg_has_role(current_user, r.oid, 'MEMBER'))
)
"""

ReadinessCheck = Callable[[], Awaitable[None]]

router = APIRouter(tags=["health"])


@router.get("/health")
async def health() -> dict[str, str]:
    """Liveness: the process is up. Does not touch any dependency."""
    return {"status": "ok"}


class Readiness:
    """Runs the readiness checks for /ready: one run at a time, and a run's answer is reused
    for CACHE_SECONDS. Probes that arrive during a run wait for it and share its answer."""

    def __init__(
        self, checks: dict[str, ReadinessCheck], clock: Callable[[], float] = time.monotonic
    ) -> None:
        self._checks = checks
        self._clock = clock
        self._lock = asyncio.Lock()
        self._statuses: dict[str, str] | None = None
        self._checked_at = 0.0

    async def statuses(self) -> dict[str, str]:
        async with self._lock:
            if self._statuses is None or self._clock() - self._checked_at >= CACHE_SECONDS:
                runs = (_run(name, check) for name, check in self._checks.items())
                self._statuses = dict(await asyncio.gather(*runs))
                self._checked_at = self._clock()
            return self._statuses


@router.get("/ready")
async def ready(request: Request) -> JSONResponse:
    """Readiness: every dependency answers. 503 if any check fails or times out."""
    statuses = await cast(Readiness, request.app.state.readiness).statuses()
    ok = all(status == "ok" for status in statuses.values())
    return JSONResponse(
        {"status": "ok" if ok else "unavailable", "checks": statuses},
        status_code=200 if ok else 503,
    )


async def _run(name: str, check: ReadinessCheck) -> tuple[str, str]:
    try:
        await asyncio.wait_for(check(), CHECK_TIMEOUT_SECONDS)
    except Exception as exc:
        # No traceback: probes hit this every few seconds while a dependency is down.
        logger.warning("readiness check failed", extra={"check": name, "error": type(exc).__name__})
        return name, "unavailable"
    return name, "ok"


def default_readiness_checks(settings: Settings) -> dict[str, ReadinessCheck]:
    async def postgres() -> None:
        dsn = libpq_url(settings.database_url)
        connection = await asyncpg.connect(dsn, timeout=CHECK_TIMEOUT_SECONDS)
        try:
            await connection.execute("SELECT 1")
        finally:
            await connection.close()

    async def redis() -> None:
        client = Redis.from_url(settings.redis_url)
        try:
            await client.ping()
        finally:
            await client.aclose()

    async def database_role() -> None:
        # A superuser or a provider's admin login reaches past this service's database, to the
        # server. See docs/go-live.md for the login this service should have.
        dsn = libpq_url(settings.database_url)
        connection = await asyncpg.connect(dsn, timeout=CHECK_TIMEOUT_SECONDS)
        try:
            too_powerful = await connection.fetchval(SERVER_RIGHTS_SQL)
        finally:
            await connection.close()
        if too_powerful:
            logger.error(
                "the database login is a superuser or has other rights on the server; "
                "use the login in docs/go-live.md"
            )
            raise PermissionError("the database login has rights on the server")

    checks: dict[str, ReadinessCheck] = {"postgres": postgres, "redis": redis}
    # Production only: the superuser of the local docker compose database is fine in dev.
    if settings.env == "prod":
        checks["database_role"] = database_role
    return checks
