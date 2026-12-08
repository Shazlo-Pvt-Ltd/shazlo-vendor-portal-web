"""Settings the seller app and the admin app must share, checked through the shared database
(ADR 0011, #338).

A different `REDIS_URL` means suspending a vendor ends no session (the admin app clears the seller
app's refresh store), and a different `OUTBOX_EVENTS_ENABLED` means only one app writes central-app
events. Neither fails a request, so each app writes a fingerprint of both into its own row at
startup and `/ready` compares it with the other app's row. The fingerprint never holds a password.
"""

import hashlib
from dataclasses import dataclass
from typing import Literal

from sqlalchemy import func, select
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.engine import make_url
from sqlalchemy.ext.asyncio import AsyncSession

from vendor_api.core.settings import Settings
from vendor_api.db.models import AppDeploymentMarker

WebApp = Literal["seller", "admin"]


@dataclass(frozen=True)
class Marker:
    redis_fingerprint: str
    outbox_events_enabled: bool


def redis_fingerprint(redis_url: str) -> str:
    """Host, port and database number of the Redis URL; credentials and scheme do not count.
    The database is read as redis-py reads it: `?db=` first, then the path, then 0."""
    url = make_url(redis_url)
    query_db = url.query.get("db")
    if isinstance(query_db, tuple):
        query_db = query_db[0] if query_db else None
    database = query_db or url.database or "0"
    where = f"{(url.host or '').lower()}:{url.port or 6379}/{database}"
    return hashlib.sha256(where.encode()).hexdigest()


def marker_for(settings: Settings) -> Marker:
    return Marker(redis_fingerprint(settings.redis_url), settings.outbox_events_enabled)


def other_app(app: WebApp) -> WebApp:
    return "admin" if app == "seller" else "seller"


def mismatches(own: Marker, other: Marker) -> list[str]:
    problems: list[str] = []
    if own.redis_fingerprint != other.redis_fingerprint:
        problems.append("REDIS_URL differs (a suspended vendor's sessions would not end)")
    if own.outbox_events_enabled != other.outbox_events_enabled:
        problems.append("OUTBOX_EVENTS_ENABLED differs")
    return problems


async def record_marker(db: AsyncSession, app: WebApp, settings: Settings) -> None:
    """Writes this app's row. Called at startup only: a probe from an old instance during a
    rolling deploy must not overwrite what the new one started with."""
    marker = marker_for(settings)
    statement = insert(AppDeploymentMarker).values(
        app=app,
        redis_fingerprint=marker.redis_fingerprint,
        outbox_events_enabled=marker.outbox_events_enabled,
    )
    await db.execute(
        statement.on_conflict_do_update(
            index_elements=[AppDeploymentMarker.app],
            set_={
                "redis_fingerprint": statement.excluded.redis_fingerprint,
                "outbox_events_enabled": statement.excluded.outbox_events_enabled,
                "updated_at": func.now(),
            },
        )
    )
    await db.commit()


def problems_with(settings: Settings, other: Marker | None) -> list[str]:
    """What differs between this app's settings and the other app's recorded marker. Empty when
    they agree, or when the other app has not started yet (nothing to compare)."""
    return [] if other is None else mismatches(marker_for(settings), other)


# The other app's row for `/ready`, which reads it on its own short connection like its other
# checks (no engine per probe).
OTHER_MARKER_SQL = (
    "SELECT redis_fingerprint, outbox_events_enabled FROM app_deployment_markers WHERE app = $1"
)


async def marker_problems(db: AsyncSession, app: WebApp, settings: Settings) -> list[str]:
    """`problems_with` the other app's row, read through the app's own session (at startup)."""
    row = await db.scalar(
        select(AppDeploymentMarker).where(AppDeploymentMarker.app == other_app(app))
    )
    other = None if row is None else Marker(row.redis_fingerprint, row.outbox_events_enabled)
    return problems_with(settings, other)
