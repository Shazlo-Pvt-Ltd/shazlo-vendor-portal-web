"""No request holds a database connection while its email is sent, on the apps' own connection
pool: the session closes only after the background tasks, so a transaction still open then would
keep its connection for as long as the mail server stalls."""

import json
import uuid
from collections.abc import AsyncIterator, Callable, Mapping
from dataclasses import dataclass
from typing import Any

import httpx
import pytest
from fakeredis import FakeAsyncRedis
from fastapi.routing import APIRoute
from order_events_support import PATH, SECRET, changed, example, headers
from shazlo_security.passwords import PasswordService
from sqlalchemy import text, update
from sqlalchemy.pool import QueuePool
from support import (
    IDENTITY_ISSUER,
    JWKS_URL,
    PASSWORD,
    Api,
    BothApps,
    Identity,
    make_account,
)
from test_isolation_structure import api_routers
from test_signup_api import SIGNUP

from vendor_api.admin_app import create_admin_app
from vendor_api.api import internal_events
from vendor_api.app import create_seller_app
from vendor_api.core.security import password_config
from vendor_api.core.settings import Settings
from vendor_api.db.models import Vendor, VendorStatus, VendorUserRole
from vendor_api.db.session import create_engine, create_sessionmaker
from vendor_api.events_app import create_events_app
from vendor_api.services.email import EmailService, EmailTemplate

SELLER, ADMIN = "/v1/vendor", "/v1/admin/vendors/{vendor_id}"
REASON = {"reason": "Because"}
PAYOUT = {"method": "upi", "upi_id": "meera@okaxis", "current_password": PASSWORD}


@dataclass(frozen=True)
class Sends:
    """A request that sends an email. `{name}` is filled in from the shop."""

    method: str
    path: str
    body: Mapping[str, object] | None
    template: EmailTemplate
    vendor_status: VendorStatus = VendorStatus.PENDING


REQUESTS = [
    Sends("PUT", f"{SELLER}/store-details/payout", PAYOUT, EmailTemplate.PAYOUT_CHANGED),
    Sends("POST", f"{SELLER}/users", {"email": "new@{domain}"}, EmailTemplate.STAFF_INVITE),
    Sends("POST", f"{SELLER}/users/{{user_id}}/resend-invite", None, EmailTemplate.STAFF_INVITE),
    Sends("POST", f"{ADMIN}/approve", {}, EmailTemplate.VENDOR_APPROVED),
    Sends("POST", f"{ADMIN}/reject", REASON, EmailTemplate.VENDOR_REJECTED),
    Sends(
        "POST",
        f"{ADMIN}/suspend",
        REASON,
        EmailTemplate.VENDOR_SUSPENDED,
        VendorStatus.APPROVED,
    ),
    Sends(
        "POST",
        f"{ADMIN}/request-info",
        {"message": "Which city?"},
        EmailTemplate.VENDOR_INFO_REQUESTED,
    ),
    Sends(
        "POST",
        "/v1/auth/signup",
        {**SIGNUP, "email": "signup@{domain}"},
        EmailTemplate.VERIFY_EMAIL,
    ),
    Sends(
        "POST",
        "/v1/auth/resend-verification",
        {"email": "unverified@{domain}"},
        EmailTemplate.VERIFY_EMAIL,
    ),
    Sends(
        "POST",
        "/v1/auth/forgot-password",
        {"email": "owner@{domain}"},
        EmailTemplate.PASSWORD_RESET,
    ),
]


@dataclass
class Shop:
    api: Api
    # What the paths and bodies name.
    names: dict[str, str]
    seller_token: str
    admin_token: str
    # For each email, its template and the connections out of the pool while it was being sent.
    sent: list[tuple[EmailTemplate, int]]

    async def set_status(self, status: VendorStatus) -> None:
        async with self.api.app.state.sessionmaker() as db:
            vendor_id = uuid.UUID(self.names["vendor_id"])
            await db.execute(update(Vendor).where(Vendor.id == vendor_id).values(status=status))
            await db.commit()

    async def send(self, request: Sends) -> httpx.Response:
        token = self.admin_token if request.path.startswith("/v1/admin") else self.seller_token
        body = request.body and {
            key: value.format(**self.names) if key == "email" and isinstance(value, str) else value
            for key, value in request.body.items()
        }
        return await self.api.http.request(
            request.method,
            request.path.format(**self.names),
            json=body,
            headers={"Authorization": f"Bearer {token}"},
        )


@pytest.fixture
async def shop(
    migrated_db: str, settings: Settings, override: Callable[..., Settings]
) -> AsyncIterator[Shop]:
    identity = Identity()
    settings = override(
        settings,
        identity_jwks_url=JWKS_URL,
        identity_issuer=IDENTITY_ISSUER,
        argon2_memory_cost_kib=8,
        argon2_time_cost=1,
    )
    redis = FakeAsyncRedis()
    seller = create_seller_app(settings, readiness_checks={}, redis=redis)
    admin = create_admin_app(
        settings, readiness_checks={}, redis=redis, identity_keys=identity.client
    )
    engine = create_engine(migrated_db)
    pool = engine.pool
    assert isinstance(pool, QueuePool)
    held = pool.checkedout
    sent: list[tuple[EmailTemplate, int]] = []

    class Sender:
        async def send(
            self, to: str, template: EmailTemplate, context: Mapping[str, object]
        ) -> None:
            sent.append((template, held()))

    for app in (seller, admin):
        app.state.sessionmaker = create_sessionmaker(engine)
        app.state.emails = EmailService(Sender())
    domain = f"{uuid.uuid4().hex}.test"
    hasher = PasswordService(password_config(settings))
    try:
        async with seller.state.sessionmaker() as db:
            owner = await make_account(db, hasher, email=f"owner@{domain}")
            await db.execute(
                update(Vendor).where(Vendor.id == owner.vendor.id).values(slug=domain[:32])
            )
            staff: dict[str, Any] = {"role": VendorUserRole.STAFF, "vendor": owner.vendor}
            await make_account(db, hasher, email=f"unverified@{domain}", verified=False, **staff)
            invited = await make_account(
                db, hasher, email=f"invited@{domain}", password=None, status="invited", **staff
            )
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=BothApps(seller, admin)),
            base_url="https://vendor-api.test",
        ) as http:
            yield Shop(
                Api(http, seller, redis, admin),
                {
                    "vendor_id": str(owner.vendor.id),
                    "user_id": str(invited.user.id),
                    "domain": domain,
                },
                seller.state.vendor_tokens.issue(
                    user_id=owner.user.id, vendor_id=owner.vendor.id, role=VendorUserRole.OWNER
                ).token,
                identity.token(["vendor_reviewer"]),
                sent,
            )
    finally:
        async with engine.begin() as connection:
            await connection.execute(text("SET LOCAL session_replication_role = replica"))
            vendors = "(SELECT id FROM vendors WHERE email LIKE :e)"
            users = f"(SELECT id FROM vendor_users WHERE vendor_id IN {vendors})"  # noqa: S608
            for statement in (
                f"DELETE FROM auth_tokens WHERE vendor_user_id IN {users}",  # noqa: S608
                *(
                    f"DELETE FROM {table} WHERE vendor_id IN {vendors}"  # noqa: S608
                    for table in (
                        "staff_invites",
                        "outbox_events",
                        "commissions",
                        "store_details",
                        "vendor_change_events",
                        "vendor_status_events",
                        "vendor_users",
                    )
                ),
                "DELETE FROM vendors WHERE email LIKE :e",
            ):
                await connection.execute(text(statement), {"e": f"%@{domain}"})
        await engine.dispose()
        await redis.aclose()


@pytest.mark.parametrize("request_", REQUESTS, ids=lambda r: r.path.rpartition("/")[2])
async def test_no_connection_is_held_while_the_email_is_sent(shop: Shop, request_: Sends) -> None:
    await shop.set_status(request_.vendor_status)
    response = await shop.send(request_)
    assert response.status_code in (200, 202, 204), response.text
    assert shop.sent == [(request_.template, 0)]


async def test_no_connection_is_held_while_an_events_email_is_sent(
    shop: Shop, settings: Settings, override: Callable[..., Settings]
) -> None:
    app = create_events_app(
        override(settings, internal_hmac_secret_inbound=SECRET), readiness_checks={}
    )
    app.state.sessionmaker = shop.api.app.state.sessionmaker
    app.state.emails = shop.api.app.state.emails
    order_id = str(uuid.uuid4())
    event = changed(
        "order-placed",
        vendor_id=shop.names["vendor_id"],
        order_id=order_id,
        number=f"SHZ-{order_id[:8]}",
        customer_id=str(uuid.uuid4()),
    )
    assert event["type"] == example("order-placed")["type"]
    body = json.dumps(event).encode()
    try:
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://vendor-events") as http:
            response = await http.post(PATH, content=body, headers=headers(body))
        assert response.status_code == 200, response.text
        assert shop.sent == [(EmailTemplate.NEW_ORDER, 0)]
    finally:
        # Committed, unlike the other order tests: removed here.
        async with shop.api.app.state.sessionmaker() as db:
            await db.execute(text("SET LOCAL session_replication_role = replica"))
            for table in ("vendor_order_items", "vendor_orders", "vendor_order_facts"):
                await db.execute(text(f"DELETE FROM {table} WHERE order_id = :o"), {"o": order_id})  # noqa: S608
            await db.execute(
                text("DELETE FROM inbox_events WHERE event_id = :e"), {"e": event["event_id"]}
            )
            await db.commit()


def test_every_route_with_background_work_is_covered() -> None:
    with_background = {
        (method, f"/v1{route.path}")
        for router in api_routers()
        # The events app's router, with its own prefix: the test above.
        if router is not internal_events.router
        for route in router.routes
        if isinstance(route, APIRoute) and route.dependant.background_tasks_param_name
        for method in route.methods or ()
    }
    assert with_background == {(r.method, r.path) for r in REQUESTS}
