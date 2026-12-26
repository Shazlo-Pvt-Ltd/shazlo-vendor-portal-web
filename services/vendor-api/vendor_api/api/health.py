import asyncio
import logging
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime
from time import monotonic
from typing import Literal, cast

import asyncpg
from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse
from redis.asyncio import Redis

from vendor_api.core.settings import Settings
from vendor_api.db.roles import (
    GROUP_ROLES,
    GROUPS_SQL,
    POWER_SQL,
    group_problems,
    power_problems,
)
from vendor_api.db.session import libpq_url
from vendor_api.services.deployment_marker import (
    OTHER_MARKER_SQL,
    Marker,
    WebApp,
    other_app,
    problems_with,
)
from vendor_api.services.outbox_admin import outbox_stats

logger = logging.getLogger(__name__)

CHECK_TIMEOUT_SECONDS = 2.0
# How long one round of checks answers every probe (see Readiness).
READY_CACHE_SECONDS = 2.0

ReadinessCheck = Callable[[], Awaitable[None]]

router = APIRouter(tags=["health"])


@router.get("/health")
async def health() -> dict[str, str]:
    """Liveness: the process is up. Does not touch any dependency."""
    return {"status": "ok"}


class Readiness:
    """The last answer of `/ready`, and the lock that lets one round of checks run at a time.

    `/ready` needs no token and each round opens connections of its own (a new Postgres connection
    per check, a new Redis client): without this, a burst of probes opened as many connections as
    it had requests, enough to use up Postgres's. Probes that arrive during a round wait for it and
    share its answer, and the answer stands for READY_CACHE_SECONDS, failures included (a failing
    database is not asked again by every probe).
    """

    def __init__(self) -> None:
        self.lock = asyncio.Lock()
        self.answer: tuple[float, int, dict[str, object]] | None = None


@router.get("/ready")
async def ready(request: Request) -> JSONResponse:
    """Readiness: every dependency answers. 503 if any check fails or times out."""
    # One round of checks answers every probe for a moment (see Readiness).
    readiness = cast(Readiness, request.app.state.readiness)
    async with readiness.lock:
        if readiness.answer is None or monotonic() - readiness.answer[0] >= READY_CACHE_SECONDS:
            status_code, body = await _check(request)
            readiness.answer = (monotonic(), status_code, body)
        _, status_code, body = readiness.answer
    return JSONResponse(body, status_code=status_code)


async def _check(request: Request) -> tuple[int, dict[str, object]]:
    checks = cast(dict[str, ReadinessCheck], request.app.state.readiness_checks)
    results = await asyncio.gather(*(_run(name, check) for name, check in checks.items()))
    statuses = dict(results)
    ok = all(status == "ok" for status in statuses.values())
    return 200 if ok else 503, {
        "status": "ok" if ok else "unavailable",
        "checks": statuses,
        # For monitoring only: it never changes the status (an alert on `dead` or on the age of
        # the oldest due event is the monitor's job). Null when it could not be read, and not
        # even tried while Postgres is failing: it would only add a second timeout to the probe.
        "outbox": await _outbox(request) if _reads_outbox(request, statuses) else None,
    }


def _reads_outbox(request: Request, statuses: dict[str, str]) -> bool:
    # The events app's login may not read the outbox.
    web_app = getattr(request.app.state, "web_app", None)
    return web_app != "receiver" and statuses.get("postgres", "ok") == "ok"


async def _outbox(request: Request) -> dict[str, int | None] | None:
    try:
        async with asyncio.timeout(CHECK_TIMEOUT_SECONDS):
            async with request.app.state.sessionmaker() as db:
                stats = await outbox_stats(db, datetime.now(UTC))
    except Exception as exc:
        logger.warning("outbox stats unavailable", extra={"error": type(exc).__name__})
        return None
    return {
        "pending": stats.pending,
        "sending": stats.sending,
        "dead": stats.dead,
        "oldest_due_age_seconds": stats.oldest_due_age_seconds,
    }


async def _run(name: str, check: ReadinessCheck) -> tuple[str, str]:
    try:
        await asyncio.wait_for(check(), CHECK_TIMEOUT_SECONDS)
    except Exception as exc:
        # No traceback: probes hit this every few seconds while a dependency is down.
        logger.warning("readiness check failed", extra={"check": name, "error": type(exc).__name__})
        return name, "unavailable"
    return name, "ok"


def default_readiness_checks(
    settings: Settings, app: WebApp | Literal["receiver"] | None = None
) -> dict[str, ReadinessCheck]:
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
        # ADR 0011: in production each app logs in as its own user with only its table rights
        # (migration 0012). One that can do more, such as the owner of the tables, is not ready.
        dsn = libpq_url(settings.database_url)
        connection = await asyncpg.connect(dsn, timeout=CHECK_TIMEOUT_SECONDS)
        try:
            row = await connection.fetchrow(POWER_SQL)
        finally:
            await connection.close()
        problems = power_problems(row) if row is not None else ["is not a known role"]
        if problems:
            logger.error("the database login can do too much", extra={"problems": problems})
            raise PermissionError("; ".join(problems))

    async def app_group() -> None:
        # The login must be in this app's group and no other's: the admin app on the seller
        # login has no power problem, so database_role passes, and then fails on requests.
        if app is None:
            raise RuntimeError("the readiness check needs the app it runs in")
        dsn = libpq_url(settings.database_url)
        connection = await asyncpg.connect(dsn, timeout=CHECK_TIMEOUT_SECONDS)
        try:
            rows = await connection.fetch(GROUPS_SQL, list(GROUP_ROLES.values()))
        finally:
            await connection.close()
        problems = group_problems(app, {row["name"] for row in rows})
        if problems:
            logger.error("the database login is not this app's", extra={"problems": problems})
            raise PermissionError(f"the {app} app's login " + "; ".join(problems))

    async def shared_settings() -> None:
        # ADR 0011: REDIS_URL and OUTBOX_EVENTS_ENABLED must match the other app's. Compared
        # with the row the other app wrote at its startup (deployment_marker.py).
        if app is None or app == "receiver":
            raise RuntimeError("the readiness check needs the web app it runs in")
        dsn = libpq_url(settings.database_url)
        connection = await asyncpg.connect(dsn, timeout=CHECK_TIMEOUT_SECONDS)
        try:
            row = await connection.fetchrow(OTHER_MARKER_SQL, other_app(app))
        finally:
            await connection.close()
        other = (
            None if row is None else Marker(row["redis_fingerprint"], row["outbox_events_enabled"])
        )
        problems = problems_with(settings, other)
        if problems:
            logger.error("the apps' shared settings differ", extra={"problems": problems})
            raise RuntimeError("; ".join(problems))

    checks: dict[str, ReadinessCheck] = {"postgres": postgres, "redis": redis}
    if app == "receiver":  # the events app: no Redis, and nothing it shares with the web apps
        del checks["redis"]
        if settings.env == "prod":
            checks["database_role"] = database_role
            checks["app_group"] = app_group
        return checks
    if settings.env == "prod":
        checks["database_role"] = database_role
        if app is not None:
            checks["app_group"] = app_group
            checks["shared_settings"] = shared_settings
    return checks
