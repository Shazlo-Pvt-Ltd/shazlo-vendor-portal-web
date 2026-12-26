"""Store details for the signed-in vendor (#265): read them all, save one section at a time.

Vendor tokens only. Everyone on the team reads them and saves the everyday sections; only the
owner changes where the money goes (`payout`) and the business details (`business`). Payout
numbers never come back: only the bank's name, the last four digits and a masked UPI ID.

A payout change also needs the owner's current password, so a stolen access token alone cannot
redirect the money, and it emails the vendor's address the masked new destination (#381).
"""

from typing import Annotated, cast

from fastapi import APIRouter, BackgroundTasks, Depends, Request, Response
from shazlo_security.rate_limit import Check
from sqlalchemy.ext.asyncio import AsyncSession

from vendor_api.api.common import Emails, no_store
from vendor_api.api.deps import (
    FORBIDDEN,
    CurrentVendorUser,
    Limits,
    Sessions,
    current_vendor_user,
    limit_store_writes,
)
from vendor_api.api.views import StoreDetailsOut, store_details_out
from vendor_api.core.errors import FieldProblems
from vendor_api.core.settings import Settings
from vendor_api.db.models import VendorUserRole
from vendor_api.db.session import get_session
from vendor_api.services.store_details import (
    OWNER_ONLY_SECTIONS,
    BrandIn,
    BusinessIn,
    ContactIn,
    DeliveryIn,
    PaymentIn,
    PayoutIn,
    ReturnsIn,
    Section,
    SectionBody,
    StoreDetailsService,
    check_payout,
    payout_changed_email,
)

router = APIRouter(prefix="/vendor/store-details", tags=["store-details"])

Db = Annotated[AsyncSession, Depends(get_session)]
Current = Annotated[CurrentVendorUser, Depends(current_vendor_user)]
WRITE_LIMIT = [Depends(limit_store_writes)]


def get_store_details(request: Request) -> StoreDetailsService:
    return cast(StoreDetailsService, request.app.state.store_details)


Service = Annotated[StoreDetailsService, Depends(get_store_details)]

# The counter of wrong current passwords per user. The payout shares change-password's: both
# check the same password, so splitting guesses between them gains nothing, and it fails closed
# (503) when Redis is down, as change-password does by default.
CURRENT_PASSWORD_LIMIT = "change_password"  # noqa: S105 - a rate-limit name, not a secret


@router.get("")
async def get_store_details_route(
    response: Response, db: Db, service: Service, current: Current
) -> StoreDetailsOut:
    """Every topic, what is still missing, and whether they are complete. A vendor that has
    saved nothing gets nulls and every required topic in `missing`."""
    no_store(response)
    return store_details_out(await service.get(db, current.vendor))


async def _save(
    section: Section,
    body: SectionBody,
    response: Response,
    db: AsyncSession,
    service: StoreDetailsService,
    current: CurrentVendorUser,
) -> StoreDetailsOut:
    no_store(response)
    if section in OWNER_ONLY_SECTIONS and current.role != VendorUserRole.OWNER:
        raise FORBIDDEN
    view = await service.save(db, current.vendor, current.user.id, section, body)
    return store_details_out(view)


@router.put("/brand", dependencies=WRITE_LIMIT)
async def save_brand(
    body: BrandIn, response: Response, db: Db, service: Service, current: Current
) -> StoreDetailsOut:
    """What the brand sells (women, men or both), where it ships from, and an optional
    Instagram handle or website (empty or null clears it)."""
    return await _save("brand", body, response, db, service, current)


@router.put("/contact", dependencies=WRITE_LIMIT)
async def save_contact(
    body: ContactIn, response: Response, db: Db, service: Service, current: Current
) -> StoreDetailsOut:
    """Who Shazlo talks to. The phone is stored as ten digits; the email in lower case."""
    return await _save("contact", body, response, db, service, current)


@router.put("/delivery", dependencies=WRITE_LIMIT)
async def save_delivery(
    body: DeliveryIn, response: Response, db: Db, service: Service, current: Current
) -> StoreDetailsOut:
    """`shazlo` (Shazlo picks up from `pickup_address`) or `own` (the brand delivers to all of
    India or to up to 50 cities or PIN codes, in `delivery_days`: 1_2, 2_3, 3_5 or 5_7)."""
    return await _save("delivery", body, response, db, service, current)


@router.put("/returns", dependencies=WRITE_LIMIT)
async def save_returns(
    body: ReturnsIn, response: Response, db: Db, service: Service, current: Current
) -> StoreDetailsOut:
    """`window_days` 0 (no returns), 7, 14 or 30. With a window, `condition`
    (unworn_with_tags, any_reason, damaged_or_wrong) and `refund_days` (2, 5 or 7) are required;
    with 0 they are stored as null whatever is sent."""
    return await _save("returns", body, response, db, service, current)


@router.put("/payment", dependencies=WRITE_LIMIT)
async def save_payment(
    body: PaymentIn, response: Response, db: Db, service: Service, current: Current
) -> StoreDetailsOut:
    """How shoppers can pay on delivery: cash and/or UPI, at least one."""
    return await _save("payment", body, response, db, service, current)


@router.put("/payout", dependencies=WRITE_LIMIT)
async def save_payout(
    body: PayoutIn,
    request: Request,
    response: Response,
    background: BackgroundTasks,
    db: Db,
    service: Service,
    current: Current,
    sessions: Sessions,
    limits: Limits,
    emails: Emails,
) -> StoreDetailsOut:
    """Owner only. Where Shazlo pays the brand: a bank account (`holder_name`,
    `account_number` of 9 to 18 digits, `ifsc`) or a UPI ID. The number is sealed and never
    returned; the answer shows the bank (from the IFSC, null for an unlisted bank) and the last
    four digits, or the masked UPI ID. Every change is audited.

    `current_password` is the owner's own, checked only once the payout itself passes its rules
    (a refused payout is a 422 whatever the password): a wrong one is
    `400 invalid_current_password` and changes nothing. Wrong ones are limited per user together
    with change-password's (`429 rate_limited`; `503 rate_limiter_unavailable` while the limiter
    is down). Each change emails the vendor's address the new destination, masked."""
    no_store(response)
    if current.role != VendorUserRole.OWNER:
        raise FORBIDDEN
    # The payout's own rules first: the password is checked only for a payout that would be
    # saved, so a right password always ends in a change and an email. Otherwise a stolen token
    # could try guesses on a payout refused anyway and learn the password unnoticed.
    problems = check_payout(body)
    if problems:
        raise FieldProblems(problems)
    # Counted before the password is checked and cleared once it verifies, like change-password.
    subject = str(current.user.id)
    rule = cast(Settings, request.app.state.settings).rate_limit_change_password_user
    await limits.check(CURRENT_PASSWORD_LIMIT, [Check("user", subject, rule)])
    await sessions.check_current_password(current.user, body.current_password)
    await limits.reset(CURRENT_PASSWORD_LIMIT, "user", subject)
    view = await service.save(db, current.vendor, current.user.id, "payout", body)
    # Queued after the commit (`save` commits), so a change that was rolled back sends nothing.
    emails.queue(background, payout_changed_email(current.vendor, view))
    return store_details_out(view)


@router.put("/business", dependencies=WRITE_LIMIT)
async def save_business(
    body: BusinessIn, response: Response, db: Db, service: Service, current: Current
) -> StoreDetailsOut:
    """Owner only. Optional legal name and GST number (checked, check character included);
    empty values are stored as null."""
    return await _save("business", body, response, db, service, current)
