"""The events app: Core's way in (docs/architecture.md section 5, ADR 0011).

It serves `POST /internal/v1/events` and the probes, on its own port, and is never published: no
public hostname may route to it, which is what keeps `/internal/*` off the internet. It logs in to
the database as `vendor_receiver`, which may write the order copy and nothing else, and holds no
signing key, payout key or Redis connection.

`uvicorn vendor_api.events_main:app --port 8005 --no-proxy-headers`
"""

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from fastapi import FastAPI
from shazlo_security.asgi import BodyLimitMiddleware, SecurityHeadersMiddleware

from vendor_api import __version__
from vendor_api.api import health, internal_events
from vendor_api.core.errors import register_exception_handlers
from vendor_api.core.logging import configure_logging
from vendor_api.core.middleware import RequestIdMiddleware
from vendor_api.core.settings import Settings, get_settings
from vendor_api.db.session import create_engine, create_sessionmaker
from vendor_api.services import internal_auth
from vendor_api.services.email import EmailService, build_sender

# Core's events are one order each, mostly far below this. The longest order the contract allows
# (200 lines, every text at its longest, escaped) is close to 1 MB and must not be refused.
EVENT_MAX_BYTES = 1024 * 1024


@asynccontextmanager
async def lifespan(app: FastAPI) -> AsyncIterator[None]:
    yield
    await app.state.engine.dispose()


def create_events_app(
    settings: Settings | None = None,
    readiness_checks: dict[str, health.ReadinessCheck] | None = None,
) -> FastAPI:
    settings = settings or get_settings()
    secret = settings.internal_hmac_secret_inbound
    if secret is None:
        raise RuntimeError("the events app needs INTERNAL_HMAC_SECRET_INBOUND")
    configure_logging(settings.log_level)
    # No docs or OpenAPI route in any environment: the contract is contracts/events.
    app = FastAPI(
        title="vendor-api (events)",
        version=__version__,
        docs_url=None,
        redoc_url=None,
        openapi_url=None,
        lifespan=lifespan,
    )
    app.state.settings = settings
    app.state.web_app = "receiver"
    app.state.inbound_verifier = internal_auth.verifier(
        settings.internal_hmac_key_id_inbound, secret.get_secret_value().encode()
    )
    app.state.engine = create_engine(settings.database_url)
    app.state.sessionmaker = create_sessionmaker(app.state.engine)
    app.state.emails = EmailService(build_sender(settings), attempts=settings.email_send_attempts)
    app.state.readiness_checks = (
        readiness_checks
        if readiness_checks is not None
        else health.default_readiness_checks(settings, "receiver")
    )
    app.state.readiness = health.Readiness()

    app.add_middleware(BodyLimitMiddleware, limits={"/internal/v1/events": EVENT_MAX_BYTES})
    app.add_middleware(RequestIdMiddleware)
    app.add_middleware(SecurityHeadersMiddleware, production=settings.env == "prod")
    register_exception_handlers(app)
    app.include_router(health.router)
    app.include_router(internal_events.router)
    return app
