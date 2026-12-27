"""What the seller app and the admin app build the same way (ADR 0011).

vendor-api is one package that runs as two deployables over one database:

- the seller app (`vendor_api.app:create_seller_app`, `vendor_api.main:app`) serves the Vendor
  Portal: `/v1/auth`, `/v1/vendor/*`, `/v1/public/*` and the vendor JWKS;
- the admin app (`vendor_api.admin_app:create_admin_app`, `vendor_api.admin_main:app`) serves
  Shazlo One's Vendors module: `/v1/admin/*` only.

Both write to the same tables, so an approval still writes its central-app event in the same
transaction (ADR 0003). Both need the same `REDIS_URL` (the admin app ends vendor sessions in the
seller app's refresh store) and the same `OUTBOX_EVENTS_ENABLED`.
"""

import logging
from collections.abc import AsyncIterator, Mapping
from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from redis.asyncio import Redis
from shazlo_security.asgi import BodyLimitMiddleware, SecurityHeadersMiddleware

from vendor_api import __version__
from vendor_api.api import health
from vendor_api.core.errors import register_exception_handlers
from vendor_api.core.logging import configure_logging
from vendor_api.core.middleware import REQUEST_ID_HEADER, RequestIdMiddleware
from vendor_api.core.settings import Settings
from vendor_api.db.session import create_engine, create_sessionmaker
from vendor_api.services.central_contract import contract
from vendor_api.services.commission import CommissionService
from vendor_api.services.core_client import CoreClient
from vendor_api.services.deployment_marker import WebApp, marker_problems, record_marker
from vendor_api.services.email import EmailService, build_sender
from vendor_api.services.outbox import OutboxWriter

logger = logging.getLogger(__name__)


async def record_shared_settings(app: FastAPI) -> None:
    """In production, writes what this app started with that the other app must share (REDIS_URL,
    OUTBOX_EVENTS_ENABLED) and logs if the other app's differ. It never stops the app: a rolling
    deploy that changes Redis restarts the apps one by one, and `/ready` is what reports it."""
    settings: Settings = app.state.settings
    if settings.env != "prod":
        return
    web_app: WebApp = app.state.web_app
    try:
        async with app.state.sessionmaker() as db:
            await record_marker(db, web_app, settings)
            problems = await marker_problems(db, web_app, settings)
    except Exception as exc:
        logger.warning("could not record shared settings", extra={"error": type(exc).__name__})
        return
    if problems:
        logger.error("the apps' shared settings differ", extra={"problems": problems})


@asynccontextmanager
async def lifespan(app: FastAPI) -> AsyncIterator[None]:
    await record_shared_settings(app)
    yield
    await app.state.engine.dispose()
    await app.state.redis.aclose()
    core = getattr(app.state, "core", None)
    if core is not None:
        await core.close()
    http = getattr(app.state, "http", None)
    if http is not None:
        await http.aclose()


def new_app(settings: Settings, title: str, web_app: WebApp) -> FastAPI:
    configure_logging(settings.log_level)
    # OpenAPI docs are for development; production does not serve them.
    docs_enabled = settings.env != "prod"
    app = FastAPI(
        title=title,
        version=__version__,
        docs_url="/docs" if docs_enabled else None,
        redoc_url=None,
        openapi_url="/openapi.json" if docs_enabled else None,
        lifespan=lifespan,
    )
    app.state.settings = settings
    app.state.web_app = web_app
    return app


def add_common_state(
    app: FastAPI,
    settings: Settings,
    *,
    redis: Redis | None,
    readiness_checks: dict[str, health.ReadinessCheck] | None,
) -> None:
    """The database, Redis, email, the outbox writer and the readiness checks."""
    # The engine and the Redis client connect lazily, so creating the app does not need either.
    app.state.engine = create_engine(settings.database_url)
    app.state.sessionmaker = create_sessionmaker(app.state.engine)
    app.state.redis = redis or Redis.from_url(settings.redis_url)
    app.state.emails = EmailService(build_sender(settings), attempts=settings.email_send_attempts)
    # The seller app writes archive events with it, the admin app approvals and status changes.
    app.state.outbox_writer = OutboxWriter(settings.outbox_events_enabled)
    # The events are checked against the contract's schemas: read them now, so a missing schema
    # or a format nobody checks stops the app at startup, not at the first approval.
    contract()
    app.state.commissions = CommissionService(app.state.outbox_writer)
    app.state.readiness_checks = (
        readiness_checks
        if readiness_checks is not None
        else health.default_readiness_checks(settings, app.state.web_app)
    )
    app.state.readiness = health.Readiness()


def add_core_client(app: FastAPI, settings: Settings) -> None:
    """The two web apps' client for commands to Core. None without the `CORE_*` settings: the
    app still starts, and the routes that need Core answer `503 service_unavailable`."""
    app.state.core = CoreClient.from_settings(settings) if settings.core_api_url else None


def add_middleware(
    app: FastAPI,
    *,
    origins: list[str],
    credentials: bool,
    methods: list[str],
    body_limits: Mapping[str, int | None] | None = None,
) -> None:
    """`body_limits` is `BodyLimitMiddleware`'s `limits`: what needs more than the default."""
    settings: Settings = app.state.settings
    # Added first, so it runs inside CORS and the request ID: its refusals carry both.
    app.add_middleware(BodyLimitMiddleware, limits=body_limits)
    # Middleware added last runs first: request ID wraps CORS so even CORS answers carry an ID.
    app.add_middleware(
        CORSMiddleware,
        allow_origins=origins,
        allow_credentials=credentials,
        allow_methods=methods,
        allow_headers=["Authorization", "Content-Type", "Idempotency-Key", REQUEST_ID_HEADER],
        # Retry-After is not a CORS-safelisted response header: without this, a browser on another
        # origin cannot read how long a 429 asks it to wait.
        expose_headers=[REQUEST_ID_HEADER, "Retry-After"],
    )
    app.add_middleware(RequestIdMiddleware)
    app.add_middleware(SecurityHeadersMiddleware, production=settings.env == "prod")
    register_exception_handlers(app)
