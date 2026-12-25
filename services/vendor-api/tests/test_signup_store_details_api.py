"""Sign-up with the store details (#288): `sells`, `city`, the optional store-details sections
and commission, and the price rule, all saved in one transaction or not at all.

Requests run as the seller app's database role, so a right the sign-up lacks fails here."""

import asyncio
import json
import uuid
from collections.abc import AsyncIterator
from typing import Any

import httpx
import pytest
from fakeredis import FakeAsyncRedis
from sqlalchemy import func, select, text
from sqlalchemy.ext.asyncio import AsyncSession, create_async_engine
from sqlalchemy.pool import NullPool
from support import SELLER_ROLE, RecordingSender, sessions_as

from vendor_api.app import create_seller_app
from vendor_api.core.settings import Settings
from vendor_api.db.models import (
    Commission,
    StoreDetails,
    Vendor,
    VendorChangeEvent,
    VendorStatusEvent,
    VendorUser,
)
from vendor_api.db.session import async_url, get_session
from vendor_api.services.commission import CommissionService
from vendor_api.services.email import ConsoleEmailSender, EmailService, EmailTemplate

PASSWORD = "correct horse battery"  # noqa: S105
EMAIL = "asha@atelier.test"
ACCOUNT = "50100123454821"
BANK = {
    "method": "bank",
    "holder_name": "Atelier Rouge",
    "account_number": "5010 0123 4548 21",
    "ifsc": "sbin0000691",
}
SECTIONS: dict[str, Any] = {
    "delivery": {
        "mode": "own",
        "areas": {"all_india": False, "places": ["Surat"]},
        "delivery_days": "2_3",
    },
    "returns": {"window_days": 7, "condition": "damaged_or_wrong", "refund_days": 2},
    "payment": {"cash": True, "upi": False},
    "payout": BANK,
    "business": {"legal_name": "Atelier Rouge LLP", "gstin": "27AAPFU0939F1ZV"},
}
NEW: dict[str, Any] = {
    "brand_name": "Atelier Rouge",
    "contact_name": "Asha Rao",
    "email": "Asha@Atelier.test",
    "phone": "+91 98765 43210",
    "password": PASSWORD,
    "terms_accepted": True,
    "price_rule_accepted": True,
    "sells": "both",
    "city": " Surat ",
    "website_or_instagram": "@atelier.rouge",
}
FULL: dict[str, Any] = {**NEW, "store_details": SECTIONS, "proposed_commission_bps": 1000}
TABLES = (
    Vendor,
    VendorUser,
    StoreDetails,
    Commission,
    VendorStatusEvent,
    VendorChangeEvent,
)


class Api:
    def __init__(self, http: httpx.AsyncClient, app: Any, sender: RecordingSender) -> None:
        self.http, self.app, self.sender = http, app, sender

    async def signup(self, body: dict[str, Any] | None = None) -> httpx.Response:
        return await self.http.post("/v1/auth/signup", json=FULL if body is None else body)


@pytest.fixture
def api_settings(settings: Settings, override: Any) -> Settings:
    result: Settings = override(settings, argon2_memory_cost_kib=8, argon2_time_cost=1)
    return result


@pytest.fixture
async def api(api_settings: Settings, session: AsyncSession) -> AsyncIterator[Api]:
    redis = FakeAsyncRedis()
    app = create_seller_app(api_settings, readiness_checks={}, redis=redis)
    sender = RecordingSender(ConsoleEmailSender("https://vendors.test", show_links=False))
    app.state.emails = EmailService(sender, retry_delay_seconds=0)
    app.dependency_overrides[get_session] = sessions_as(session, SELLER_ROLE)
    transport = httpx.ASGITransport(app=app, raise_app_exceptions=False)
    async with httpx.AsyncClient(transport=transport, base_url="https://vendors.test") as http:
        yield Api(http, app, sender)
    await redis.aclose()


async def rows(session: AsyncSession, model: type[Any]) -> list[Any]:
    result = await session.scalars(select(model).execution_options(populate_existing=True))
    return list(result)


async def counts(session: AsyncSession) -> list[int]:
    return [
        int(await session.scalar(select(func.count()).select_from(model)) or 0) for model in TABLES
    ]


def locations(response: httpx.Response) -> set[str]:
    assert response.status_code == 422, response.text
    error = response.json()["error"]
    assert error["code"] == "validation_error", response.text
    return {".".join(str(part) for part in d["loc"]) for d in error["details"]}


def code_of(response: httpx.Response) -> str:
    return str(response.json()["error"]["code"])


def without(body: dict[str, Any], *keys: str) -> dict[str, Any]:
    return {k: v for k, v in body.items() if k not in keys}


def with_section(name: str, value: Any) -> dict[str, Any]:
    return {**FULL, "store_details": {**SECTIONS, name: value}}


# --- what is saved --------------------------------------------------------------------------


async def test_a_full_signup_saves_everything(api: Api, session: AsyncSession) -> None:
    response = await api.signup()
    assert response.status_code == 202, response.text

    (vendor,) = await rows(session, Vendor)
    assert vendor.status == "pending"
    assert (vendor.product_type, vendor.price_min_paise, vendor.price_max_paise) == (
        None,
        None,
        None,
    )
    assert vendor.price_rule_accepted_at is not None
    (owner,) = await rows(session, VendorUser)
    assert owner.terms_accepted_at is not None

    (store,) = await rows(session, StoreDetails)
    assert (store.sells, store.city, store.instagram_or_website) == (
        "both",
        "Surat",
        "@atelier.rouge",
    )
    assert (store.contact_name, store.contact_phone, store.contact_email) == (
        "Asha Rao",
        "9876543210",
        EMAIL,
    )
    assert store.delivery["areas"]["places"] == ["Surat"]
    assert (store.return_window_days, store.refund_days) == (7, 2)
    assert (store.pod_cash, store.pod_upi) == (True, False)
    assert (store.payout_method, store.payout_ifsc, store.payout_account_last4) == (
        "bank",
        "SBIN0000691",
        "4821",
    )
    assert store.updated_by == owner.id
    assert store.gstin == "27AAPFU0939F1ZV"
    # Sealed to this vendor: it opens with the key, and the number is nowhere in the clear.
    opened = api.app.state.payout_cipher.open(store.payout_secret, vendor.id, "account_number")
    assert opened == ACCOUNT
    assert ACCOUNT.encode() not in store.payout_secret

    (commission,) = await rows(session, Commission)
    assert (commission.state, commission.proposed_bps, commission.agreed_bps) == (
        "proposed",
        1000,
        None,
    )
    changes = await rows(session, VendorChangeEvent)
    assert sorted((c.subject, c.action) for c in changes) == sorted(
        [(s, "saved") for s in ("brand", "contact", *SECTIONS)] + [("commission", "proposed")]
    )
    assert {c.actor_id for c in changes} == {owner.id}
    assert ACCOUNT not in json.dumps([c.detail for c in changes])
    assert len(await rows(session, VendorStatusEvent)) == 1

    # Only the verification email: a payout given at sign-up is not a changed payout.
    assert [template for _, template, _ in api.sender.sent] == [EmailTemplate.VERIFY_EMAIL]


async def test_without_the_optional_parts(api: Api, session: AsyncSession) -> None:
    response = await api.signup(without(NEW, "website_or_instagram"))
    assert response.status_code == 202, response.text
    (store,) = await rows(session, StoreDetails)
    assert (store.sells, store.city, store.instagram_or_website) == ("both", "Surat", None)
    assert store.contact_name == "Asha Rao"
    assert (store.delivery, store.payout_method, store.pod_cash) == (None, None, None)
    assert await rows(session, Commission) == []


@pytest.mark.parametrize("empty", [{}, None])
async def test_empty_or_null_store_details(api: Api, session: AsyncSession, empty: Any) -> None:
    body = {**NEW, "store_details": empty, "proposed_commission_bps": None}
    assert (await api.signup(body)).status_code == 202
    (store,) = await rows(session, StoreDetails)
    assert store.delivery is None


@pytest.mark.parametrize("name", list(SECTIONS))
async def test_each_section_is_optional(api: Api, session: AsyncSession, name: str) -> None:
    response = await api.signup({**FULL, "store_details": without(SECTIONS, name)})
    assert response.status_code == 202, response.text
    assert len(await rows(session, Vendor)) == 1


async def test_an_old_client_may_still_send_product_type_and_prices(
    api: Api, session: AsyncSession
) -> None:
    body = {**NEW, "product_type": "apparel", "price_min_paise": 100, "price_max_paise": 200}
    assert (await api.signup(body)).status_code == 202
    (vendor,) = await rows(session, Vendor)
    assert (vendor.product_type, vendor.price_min_paise, vendor.price_max_paise) == (
        "apparel",
        100,
        200,
    )


@pytest.mark.parametrize("prices", [{"price_min_paise": 100}, {"price_max_paise": 100}])
async def test_a_price_range_needs_both_ends(
    api: Api, session: AsyncSession, prices: dict[str, int]
) -> None:
    assert (await api.signup({**NEW, **prices})).status_code == 422
    assert await counts(session) == [0] * len(TABLES)


@pytest.mark.parametrize("phone", ["+44 20 7946 0958", "1234567"])
async def test_a_phone_that_is_not_indian_leaves_the_contact_section_to_fill_in(
    api: Api, session: AsyncSession, phone: str
) -> None:
    assert (await api.signup({**FULL, "phone": phone})).status_code == 202
    (store,) = await rows(session, StoreDetails)
    assert (store.contact_name, store.contact_phone, store.contact_email) == (None, None, None)


# --- what is refused, and nothing saved --------------------------------------------------------


async def refused(api: Api, session: AsyncSession, body: dict[str, Any]) -> httpx.Response:
    response = await api.signup(body)
    assert response.status_code == 422, response.text
    assert await counts(session) == [0] * len(TABLES)
    assert api.sender.sent == []
    for secret in (ACCOUNT, "5010 0123 4548 21", PASSWORD):
        assert secret not in response.text
    return response


@pytest.mark.parametrize("field", ["sells", "city", "price_rule_accepted"])
async def test_the_new_fields_are_required(api: Api, session: AsyncSession, field: str) -> None:
    response = await refused(api, session, without(FULL, field))
    assert locations(response) == {f"body.{field}"}


@pytest.mark.parametrize("value", [False])
async def test_the_price_rule_must_be_accepted(
    api: Api, session: AsyncSession, value: bool
) -> None:
    response = await refused(api, session, {**FULL, "price_rule_accepted": value})
    assert code_of(response) == "price_rule_not_accepted"


@pytest.mark.parametrize("value", ["true", 1, None])
async def test_the_price_rule_is_a_boolean(api: Api, session: AsyncSession, value: Any) -> None:
    response = await refused(api, session, {**FULL, "price_rule_accepted": value})
    assert locations(response) == {"body.price_rule_accepted"}


@pytest.mark.parametrize(
    ("changes", "location"),
    [
        ({"sells": "kids"}, "body.sells"),
        ({"city": ""}, "body.city"),
        ({"city": "   "}, "body.city"),
        ({"city": "x" * 81}, "body.city"),
        ({"city": "Su\u202erat"}, "body.city"),
        ({"city": "Su\x00rat"}, "body.city"),
        ({"website_or_instagram": "not a link at all"}, "body.website_or_instagram"),
        ({"proposed_commission_bps": 4001}, "body.proposed_commission_bps"),
        ({"proposed_commission_bps": -1}, "body.proposed_commission_bps"),
        ({"proposed_commission_bps": "1000"}, "body.proposed_commission_bps"),
        ({"proposed_commission_bps": 10.5}, "body.proposed_commission_bps"),
        ({"proposed_commission_bps": True}, "body.proposed_commission_bps"),
    ],
)
async def test_a_bad_field(
    api: Api, session: AsyncSession, changes: dict[str, Any], location: str
) -> None:
    assert locations(await refused(api, session, {**FULL, **changes})) == {location}


@pytest.mark.parametrize("rate", [0, 4000])
async def test_the_commission_limits_are_accepted(
    api: Api, session: AsyncSession, rate: int
) -> None:
    assert (await api.signup({**FULL, "proposed_commission_bps": rate})).status_code == 202
    (commission,) = await rows(session, Commission)
    assert (commission.state, commission.proposed_bps) == ("proposed", rate)


EMPTY_SECTION = {
    "delivery": {"body.store_details.delivery.mode"},
    "returns": {"body.store_details.returns.window_days"},
    "payment": {"body.store_details.payment.cash", "body.store_details.payment.upi"},
    "payout": {"body.store_details.payout.method"},
}


@pytest.mark.parametrize("name", list(EMPTY_SECTION))
async def test_an_empty_section(api: Api, session: AsyncSession, name: str) -> None:
    response = await refused(api, session, with_section(name, {}))
    assert locations(response) == EMPTY_SECTION[name]


async def test_empty_business_details_are_fine(api: Api, session: AsyncSession) -> None:
    assert (await api.signup(with_section("business", {}))).status_code == 202


# The same rules and messages as `PUT /v1/vendor/store-details/{section}`.
WRONG_SECTIONS = [
    (
        "delivery",
        {"mode": "shazlo"},
        "delivery.pickup_address",
        "Enter the pickup address.",
    ),
    (
        "delivery",
        {"mode": "own", "areas": {"all_india": False, "places": []}, "delivery_days": "2_3"},
        "delivery.areas",
        "Add the cities or PIN codes you deliver to, or choose All of India.",
    ),
    ("returns", {"window_days": 3}, "returns.window_days", "Choose a return window."),
    (
        "payment",
        {"cash": False, "upi": False},
        "payment",
        "Choose at least one way to pay on delivery.",
    ),
    (
        "payout",
        {**BANK, "account_number": "12"},
        "payout.account_number",
        "An account number has 9 to 18 digits.",
    ),
    (
        "payout",
        {"method": "upi", "upi_id": "nope"},
        "payout.upi_id",
        "Enter a UPI ID like name@okhdfcbank.",
    ),
    (
        "business",
        {"gstin": "27AAPFU0939F1ZA"},
        "business.gstin",
        "Check the GST number: 15 characters, like 27AAPFU0939F1ZV.",
    ),
]


@pytest.mark.parametrize(("name", "value", "where", "message"), WRONG_SECTIONS)
async def test_a_wrong_section(
    api: Api, session: AsyncSession, name: str, value: Any, where: str, message: str
) -> None:
    response = await refused(api, session, with_section(name, value))
    (detail,) = response.json()["error"]["details"]
    assert ".".join(detail["loc"]) == f"body.store_details.{where}"
    assert detail["msg"] == message


@pytest.mark.parametrize("name", list(SECTIONS))
@pytest.mark.parametrize("value", [[], "x", 1])
async def test_a_section_that_is_not_an_object(
    api: Api, session: AsyncSession, name: str, value: Any
) -> None:
    response = await refused(api, session, with_section(name, value))
    assert locations(response) == {f"body.store_details.{name}"}


@pytest.mark.parametrize(
    ("name", "value", "where"),
    [
        ("brand", {"sells": "men", "city": "Pune"}, "brand"),
        ("contact", {}, "contact"),
        ("payout", {**BANK, "current_password": PASSWORD}, "payout.current_password"),
    ],
)
async def test_a_section_or_field_signup_does_not_take(
    api: Api, session: AsyncSession, name: str, value: Any, where: str
) -> None:
    response = await refused(api, session, with_section(name, value))
    assert locations(response) == {f"body.store_details.{where}"}


async def test_every_rule_broken_is_listed_at_once(api: Api, session: AsyncSession) -> None:
    body = {
        **FULL,
        "city": "x",
        "proposed_commission_bps": 9999,
        "store_details": {name: value for name, value, _, _ in WRONG_SECTIONS},
    }
    assert locations(await refused(api, session, body)) == {
        "body.city",
        "body.proposed_commission_bps",
        "body.store_details.delivery.areas",
        "body.store_details.returns.window_days",
        "body.store_details.payment",
        "body.store_details.payout.upi_id",
        "body.store_details.business.gstin",
    }


async def test_a_gst_number_of_another_state_is_accepted(api: Api, session: AsyncSession) -> None:
    # No rule ties the GST state code to the city or the pickup address (Store details has none).
    body = with_section("business", {"gstin": "29AAPFU0939F1ZR"})
    assert (await api.signup(body)).status_code == 202


async def test_a_huge_body_is_refused_before_it_is_read(api: Api, session: AsyncSession) -> None:
    body = {**FULL, **{f"extra_{n}": "x" * 50 for n in range(20_000)}}
    response = await api.signup(body)
    assert response.status_code == 413, response.text[:300]
    assert code_of(response) == "content_too_large"
    assert len(response.text) < 1000
    assert await counts(session) == [0] * len(TABLES)


async def test_a_huge_chunked_body_is_refused_too(api: Api, session: AsyncSession) -> None:
    async def chunks() -> AsyncIterator[bytes]:
        for _ in range(100):
            yield b" " * 16_384

    response = await api.http.post(
        "/v1/auth/signup", content=chunks(), headers={"Content-Type": "application/json"}
    )
    assert response.status_code == 413, response.text[:300]


async def test_the_longest_real_signup_is_not_too_large(api: Api, session: AsyncSession) -> None:
    places = [f"{n:02d}" + "\u0915" * 78 for n in range(50)]
    body = with_section(
        "delivery",
        {"mode": "own", "areas": {"all_india": False, "places": places}, "delivery_days": "1_2"},
    )
    assert (await api.signup(body)).status_code == 202


# --- all or nothing -----------------------------------------------------------------------------


async def test_a_failure_late_in_the_signup_leaves_nothing(
    api: Api, session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    async def fail(*_: Any, **__: Any) -> None:
        raise RuntimeError("boom")

    monkeypatch.setattr(CommissionService, "apply", fail)
    response = await api.signup()
    assert response.status_code == 500
    assert await counts(session) == [0] * len(TABLES)
    assert api.sender.sent == []
    monkeypatch.undo()
    assert (await api.signup()).status_code == 202


async def test_a_payout_that_cannot_be_sealed_leaves_nothing(
    api: Api, session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    def fail(*_: Any) -> bytes:
        raise RuntimeError("no key")

    monkeypatch.setattr(api.app.state.payout_cipher, "seal", fail)
    assert (await api.signup()).status_code == 500
    assert await counts(session) == [0] * len(TABLES)


# --- nothing is revealed about who is registered --------------------------------------------------


async def test_a_registered_email_in_any_case_answers_the_same_and_changes_nothing(
    api: Api, session: AsyncSession
) -> None:
    first = await api.signup()
    before = await counts(session)
    (store,) = await rows(session, StoreDetails)
    secret = store.payout_secret

    again = await api.signup(
        {
            **with_section("payout", {"method": "upi", "upi_id": "thief@okaxis"}),
            "email": "ASHA@ATELIER.TEST",
        }
    )

    assert (again.status_code, again.json()) == (first.status_code, first.json())
    assert await counts(session) == before
    (store,) = await rows(session, StoreDetails)
    assert (store.payout_method, store.payout_secret) == ("bank", secret)
    assert [template for _, template, _ in api.sender.sent] == [
        EmailTemplate.VERIFY_EMAIL,
        EmailTemplate.ACCOUNT_EXISTS,
    ]


async def test_a_refusal_is_the_same_for_a_registered_email(api: Api) -> None:
    bad = with_section("returns", {"window_days": 3})
    unknown = await api.signup(bad)
    assert (await api.signup()).status_code == 202
    known = await api.signup(bad)
    first, second = unknown.json()["error"], known.json()["error"]
    first.pop("request_id"), second.pop("request_id")
    assert (unknown.status_code, first) == (known.status_code, second)


async def test_two_signups_with_one_email_at_once_make_one_account(
    api_settings: Settings, migrated_db: str
) -> None:
    # Real connections and commits: the two requests race in the database.
    engine = create_async_engine(async_url(migrated_db), poolclass=NullPool)
    email = f"race-{uuid.uuid4().hex[:10]}@race.test"
    redis = FakeAsyncRedis()
    app = create_seller_app(api_settings, readiness_checks={}, redis=redis)
    sender = RecordingSender(ConsoleEmailSender("https://vendors.test", show_links=False))
    app.state.emails = EmailService(sender, retry_delay_seconds=0)

    async def own_session() -> AsyncIterator[AsyncSession]:
        async with AsyncSession(engine, expire_on_commit=False) as db:
            await db.execute(text(f"SET ROLE {SELLER_ROLE}"))
            try:
                yield db
            finally:
                await db.rollback()
                await db.execute(text("RESET ROLE"))

    app.dependency_overrides[get_session] = own_session
    try:
        transport = httpx.ASGITransport(app=app, raise_app_exceptions=False)
        async with httpx.AsyncClient(transport=transport, base_url="https://vendors.test") as http:
            answers = await asyncio.gather(
                *(
                    http.post("/v1/auth/signup", json={**FULL, "email": e})
                    for e in (email, email.upper())
                )
            )
        assert [a.status_code for a in answers] == [202, 202]
        async with engine.connect() as connection:
            ids = list(
                await connection.scalars(
                    text("SELECT id FROM vendors WHERE email = :e"), {"e": email}
                )
            )
            assert len(ids) == 1
            for table in ("vendor_users", "store_details", "commissions"):
                n = await connection.scalar(
                    text(f"SELECT count(*) FROM {table} WHERE vendor_id = :v"),  # noqa: S608
                    {"v": ids[0]},
                )
                assert n == 1, table
    finally:
        async with engine.begin() as connection:
            # The audit is append-only and vendors are never deleted, by trigger.
            await connection.execute(text("SET LOCAL session_replication_role = replica"))
            mine = "(SELECT id FROM vendors WHERE email = :e)"
            await connection.execute(
                text(
                    "DELETE FROM auth_tokens WHERE vendor_user_id IN "  # noqa: S608
                    f"(SELECT id FROM vendor_users WHERE vendor_id IN {mine})"
                ),
                {"e": email},
            )
            for table in (
                "vendor_change_events",
                "vendor_status_events",
                "store_details",
                "commissions",
                "vendor_users",
            ):
                await connection.execute(
                    text(f"DELETE FROM {table} WHERE vendor_id IN {mine}"),  # noqa: S608
                    {"e": email},
                )
            await connection.execute(text("DELETE FROM vendors WHERE email = :e"), {"e": email})
        await engine.dispose()
        await redis.aclose()


# The contact section is made from these, so its rules for what people type hold here too.
@pytest.mark.parametrize("name", ["Asha\u202eoaR", "\u3164", "Asha\u200bRao"])
async def test_a_contact_name_the_contact_section_would_refuse(
    api: Api, session: AsyncSession, name: str
) -> None:
    response = await refused(api, session, {**FULL, "contact_name": name})
    assert locations(response) == {"body.contact_name"}


async def test_a_name_in_an_indian_script_keeps_its_joiners(
    api: Api, session: AsyncSession
) -> None:
    name = "\u0915\u094d\u200d\u0937 Rao"
    assert (await api.signup({**FULL, "contact_name": name})).status_code == 202
    (store,) = await rows(session, StoreDetails)
    assert store.contact_name == name


async def test_a_sign_up_sent_again_after_a_timeout_changes_nothing(
    api: Api, session: AsyncSession
) -> None:
    assert (await api.signup()).status_code == 202
    before = await counts(session)
    assert (await api.signup()).status_code == 202
    assert await counts(session) == before
