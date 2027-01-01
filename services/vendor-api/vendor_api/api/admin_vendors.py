"""Vendor accounts for admins: find them, and approve, reject or suspend them.

Part of the admin group (`/v1/admin/*`, identity-api tokens only, role `vendor_reviewer` or
`super_admin`, enforced once by the router-level dependency). The admin who acts is always the
token's `sub`, never anything in the request. See `services/vendor_accounts.py` for the
transitions.
"""

import uuid
from dataclasses import asdict
from datetime import datetime
from typing import Annotated, Literal, cast

from fastapi import APIRouter, BackgroundTasks, Depends, Query, Request, Response
from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    StrictBool,
    StrictInt,
    field_validator,
    model_validator,
)
from sqlalchemy.ext.asyncio import AsyncSession

from vendor_api.api.admin import AdminRequest, Reviewer, reviewer_dependency
from vendor_api.api.common import Emails, no_store
from vendor_api.api.views import (
    CommissionOut,
    Commissions,
    StoreDetailsOut,
    commission_out,
    store_details_of_vendor,
)
from vendor_api.core.validation import DatabaseText, MultilineText, VisibleText
from vendor_api.db.models import (
    COMMISSION_CONTRACT_MAX_BPS,
    CommissionState,
    Vendor,
    VendorChangeEvent,
    VendorStatus,
    VendorStatusEvent,
)
from vendor_api.db.session import get_session
from vendor_api.services.commission import CommissionService, CommissionView
from vendor_api.services.vendor_accounts import (
    MAX_PAGE_SIZE,
    VENDOR_NOT_FOUND,
    ApprovalTerms,
    VendorAccountService,
    VendorAction,
    VendorDetail,
    VendorExtras,
    VendorSort,
)
from vendor_api.services.vendor_products import VendorProductService

router = APIRouter(
    prefix="/admin/vendors", tags=["admin-vendors"], dependencies=[Depends(reviewer_dependency)]
)

Db = Annotated[AsyncSession, Depends(get_session)]


def get_vendor_accounts(request: Request) -> VendorAccountService:
    return cast(VendorAccountService, request.app.state.vendor_accounts)


Accounts = Annotated[VendorAccountService, Depends(get_vendor_accounts)]


def _trim(value: object) -> object:
    return value.strip() if isinstance(value, str) else value


class ReasonRequest(AdminRequest):
    """Rejecting and suspending need a reason, which the vendor is told: a missing, empty or
    whitespace-only one is a 422."""

    model_config = ConfigDict(
        json_schema_extra={"examples": [{"reason": "Repeated chargebacks: contact support."}]}
    )

    reason: DatabaseText = Field(min_length=1, max_length=2000)

    @field_validator("reason", mode="before")
    @classmethod
    def _trim_reason(cls, value: object) -> object:
        return _trim(value)


class ApproveVendorRequest(AdminRequest):
    """A reason is optional when approving (for example why a rejection was overturned).
    Approving an application also sends the agreed commission and the agreement's reference."""

    model_config = ConfigDict(
        json_schema_extra={
            "examples": [
                {"reason": "Documents checked."},
                {
                    "commission_bps": 1200,
                    "agreement_ref": "signed_offline",
                    "expected_status": "pending",
                },
                {},
            ]
        }
    )

    reason: DatabaseText | None = Field(default=None, max_length=2000)
    # Set as the agreed rate in the same transaction as the approval.
    commission_bps: StrictInt | None = Field(default=None, ge=0, le=COMMISSION_CONTRACT_MAX_BPS)
    # Kept in the commission change's audit detail, so it needs `commission_bps`.
    agreement_ref: VisibleText | None = Field(default=None, max_length=100)
    # Must be the email the vendor signed up with: changing the login email is not built.
    owner_email: str | None = Field(default=None, max_length=320)
    # The reviewer checked that the Instagram or website shows the applicant's own work: needed to
    # approve a pending vendor that gave a link, and ignored otherwise.
    own_work_confirmed: StrictBool | None = None
    # The status the reviewer saw: `409 invalid_status_transition` if it is another now.
    expected_status: Literal["pending", "suspended"] | None = None

    @field_validator("reason", "agreement_ref", "owner_email", mode="before")
    @classmethod
    def _trim_text(cls, value: object) -> object:
        value = _trim(value)
        return value or None

    @model_validator(mode="after")
    def _agreement_needs_a_rate(self) -> "ApproveVendorRequest":
        if self.agreement_ref is not None and self.commission_bps is None:
            raise ValueError("send commission_bps with agreement_ref")
        return self


class RequestInfoRequest(AdminRequest):
    """The question, which the applicant is emailed."""

    model_config = ConfigDict(
        json_schema_extra={"examples": [{"message": "Which pieces do you make yourselves?"}]}
    )

    message: MultilineText = Field(min_length=1, max_length=2000)

    @field_validator("message", mode="before")
    @classmethod
    def _trim_message(cls, value: object) -> object:
        return _trim(value)


class VendorOut(BaseModel):
    id: uuid.UUID
    name: str
    slug: str
    email: str
    phone: str
    contact_name: str
    # Null for a brand that signed up without them.
    product_type: str | None
    website_or_instagram: str | None
    price_min_paise: int | None
    price_max_paise: int | None
    status: str
    # Why the vendor is in this status (rejection and suspension; optional on approval).
    status_reason: str | None
    status_changed_at: datetime | None
    # The admin who last changed the status (an identity-api id).
    status_changed_by: uuid.UUID | None
    created_at: datetime
    # The brand's commission (#265): `state` not_set, proposed, sent_back or agreed.
    commission: CommissionOut
    # From the store details; null until the brand saved that section.
    city: str | None
    sells: Literal["women", "men", "both"] | None
    # Products shoppers see now: 0 unless the vendor is approved.
    live_products: int
    # When a still-pending applicant was last asked for more information; null if never.
    info_requested_at: datetime | None
    # Whether the owner proved the login email; null when the vendor has no owner. An applicant
    # who signed up and has not cannot be approved yet.
    owner_email_verified: bool | None


class VendorCountsOut(BaseModel):
    # Every vendor by tab, whatever the filters. `applied` and `under_review` are the pending
    # ones without and with a question asked.
    all: int
    applied: int
    under_review: int
    approved: int
    rejected: int
    suspended: int
    rate_to_review: int


class VendorPageOut(BaseModel):
    items: list[VendorOut]
    total: int
    limit: int
    offset: int
    counts: VendorCountsOut
    # Every city any vendor ships from, for the city filter.
    cities: list[str]


class StatusEventOut(BaseModel):
    from_status: str | None
    to_status: str
    actor_type: str
    actor_id: uuid.UUID | None
    reason: str | None
    created_at: datetime


class CommissionEventOut(BaseModel):
    # proposed (by the brand), approved, sent_back or set.
    action: str
    actor_type: str
    actor_id: uuid.UUID | None
    agreed_bps_before: int | None
    agreed_bps: int | None
    proposed_bps: int | None
    note: str | None
    created_at: datetime


class CheckOut(BaseModel):
    code: Literal["duplicate_contact", "gst_format"]
    ok: bool
    # duplicate_contact: how many other vendors were compared.
    compared: int | None
    # gst_format: the number checked.
    value: str | None


class VendorDetailOut(VendorOut):
    # The status history, oldest first. The first event is the vendor signing up; one from
    # pending to pending is a request for more information.
    events: list[StatusEventOut]
    # The commission history, oldest first.
    commission_events: list[CommissionEventOut]
    # Whether shoppers see the brand page now.
    brand_live: bool
    checks: list[CheckOut]
    # When the owner accepted the seller terms.
    terms_accepted_at: datetime | None
    # When the brand agreed to the price rule; null if it signed up before that was asked.
    price_rule_accepted_at: datetime | None


class VendorProductOut(BaseModel):
    id: uuid.UUID
    title: str
    # pending_review (a version waits, also for a live product), approved (live) or rejected.
    status: str
    # The lowest price on sale in the version shown; null when it has none.
    price_paise: int | None
    thumbnail_url: str | None
    # When the version shown was submitted.
    submitted_at: datetime | None
    # How many of the 4 named and 5 try-on photos the version shown lacks; 0 for one saved
    # before photos had slots.
    photos_missing: int
    # The waiting review and the version it is about, for approving it (`bulk-approve`) or opening
    # it; null when nothing waits.
    review_id: uuid.UUID | None
    version: int | None


class VendorProductsOut(BaseModel):
    items: list[VendorProductOut]
    total: int
    limit: int
    offset: int


def vendor_out(vendor: Vendor, commission: CommissionView, extras: VendorExtras) -> VendorOut:
    return VendorOut(
        city=extras.city,
        sells=cast(Literal["women", "men", "both"] | None, extras.sells),
        live_products=extras.live_products,
        info_requested_at=extras.info_requested_at,
        owner_email_verified=extras.owner_email_verified,
        id=vendor.id,
        name=vendor.name,
        slug=vendor.slug,
        email=vendor.email,
        phone=vendor.phone,
        contact_name=vendor.contact_name,
        product_type=vendor.product_type,
        website_or_instagram=vendor.website_or_instagram,
        price_min_paise=vendor.price_min_paise,
        price_max_paise=vendor.price_max_paise,
        status=vendor.status,
        status_reason=vendor.status_reason,
        status_changed_at=vendor.status_changed_at,
        status_changed_by=vendor.status_changed_by,
        created_at=vendor.created_at,
        commission=commission_out(commission),
    )


def _event(event: VendorStatusEvent) -> StatusEventOut:
    return StatusEventOut(
        from_status=event.from_status,
        to_status=event.to_status,
        actor_type=event.actor_type,
        actor_id=event.actor_id,
        reason=event.reason,
        created_at=event.created_at,
    )


def _commission_event(event: VendorChangeEvent) -> CommissionEventOut:
    kept = event.detail or {}
    before, after = kept.get("from") or {}, kept.get("to") or {}
    return CommissionEventOut(
        action=event.action,
        actor_type=event.actor_type,
        actor_id=event.actor_id,
        agreed_bps_before=before.get("agreed_bps"),
        agreed_bps=after.get("agreed_bps"),
        proposed_bps=after.get("proposed_bps"),
        note=kept.get("note"),
        created_at=event.created_at,
    )


def detail_out(detail: VendorDetail, commission: CommissionView) -> VendorDetailOut:
    return VendorDetailOut(
        **vendor_out(detail.vendor, commission, detail.extras).model_dump(),
        events=[_event(e) for e in detail.events],
        commission_events=[_commission_event(e) for e in detail.commission_events],
        brand_live=detail.brand_live,
        checks=[CheckOut(**asdict(check)) for check in detail.checks],
        terms_accepted_at=detail.terms_accepted_at,
        price_rule_accepted_at=detail.vendor.price_rule_accepted_at,
    )


@router.get("")
async def list_vendors(
    response: Response,
    db: Db,
    accounts: Accounts,
    commissions: Commissions,
    status: Annotated[
        Literal["pending", "applied", "under_review", "approved", "rejected", "suspended", "all"],
        Query(
            description="`pending` (default: `applied` and `under_review`), `applied`, "
            "`under_review` (asked for more information), `approved`, `rejected`, `suspended` "
            "or `all`"
        ),
    ] = "pending",
    q: Annotated[
        DatabaseText | None,
        Query(max_length=100, description="Part of the name, slug, email, contact name or phone"),
    ] = None,
    city: Annotated[
        DatabaseText | None, Query(max_length=200, description="Ships from exactly this city")
    ] = None,
    sort: Annotated[
        VendorSort | None,
        Query(
            description="`name`, `newest` or `products` (most live first). Without it, pending "
            "oldest first and everything else newest first"
        ),
    ] = None,
    commission: Annotated[
        CommissionState | None,
        Query(description="Only brands whose commission is in this state (`proposed`: to review)"),
    ] = None,
    limit: Annotated[int, Query(ge=1, le=MAX_PAGE_SIZE)] = 25,
    offset: Annotated[int, Query(ge=0, le=100_000)] = 0,
) -> VendorPageOut:
    """Vendors, paged, with the counts by tab and every city. Pending applications come oldest
    first, so the one that has waited longest is on top; other statuses come newest first."""
    no_store(response)
    asked = {"applied": False, "under_review": True}.get(status)
    if asked is not None:
        status = "pending"
    page = await accounts.list_vendors(
        db,
        status=None if status == "all" else VendorStatus(status),
        search=q.strip() if q else None,
        info_requested=asked,
        city=city or None,
        sort=sort,
        commission=commission,
        limit=limit,
        offset=offset,
    )
    terms = await commissions.views(db, [v.id for v in page.items])
    return VendorPageOut(
        items=[vendor_out(v, terms[v.id], page.extras[v.id]) for v in page.items],
        counts=VendorCountsOut(**asdict(page.counts)),
        cities=page.cities,
        total=page.total,
        limit=page.limit,
        offset=page.offset,
    )


@router.get("/{vendor_id}")
async def get_vendor(
    vendor_id: uuid.UUID, response: Response, db: Db, accounts: Accounts, commissions: Commissions
) -> VendorDetailOut:
    """One vendor with its status history and commission."""
    no_store(response)
    detail = await accounts.get_vendor(db, vendor_id)
    return detail_out(detail, await commissions.get(db, vendor_id))


@router.get("/{vendor_id}/store-details")
async def get_vendor_store_details(
    vendor_id: uuid.UUID, response: Response, db: Db
) -> StoreDetailsOut:
    """A vendor's store details as the vendor sees them: payouts masked (bank, last four digits
    or a masked UPI ID), never the number. `404` for an unknown vendor."""
    no_store(response)
    found = await store_details_of_vendor(db, vendor_id)
    if found is None:
        raise VENDOR_NOT_FOUND
    return found


@router.get("/{vendor_id}/products")
async def list_vendor_products(
    vendor_id: uuid.UUID,
    response: Response,
    db: Db,
    limit: Annotated[int, Query(ge=1, le=MAX_PAGE_SIZE)] = 50,
    offset: Annotated[int, Query(ge=0, le=100_000)] = 0,
) -> VendorProductsOut:
    """The vendor's submitted and live products, paged: those waiting for review first (the one
    waiting longest on top), then the rest, newest first. Drafts never submitted and archived
    products are left out. `404` for an unknown vendor."""
    no_store(response)
    page = await VendorProductService().list_products(db, vendor_id, limit=limit, offset=offset)
    return VendorProductsOut(
        items=[VendorProductOut(**asdict(item)) for item in page.items],
        total=page.total,
        limit=limit,
        offset=offset,
    )


async def _changed_vendor(
    db: AsyncSession,
    vendor_id: uuid.UUID,
    accounts: VendorAccountService,
    commissions: CommissionService,
) -> VendorDetailOut:
    """The answer to a change that emails the vendor. It ends the transaction its reads opened:
    the session closes only after the email is sent, and must not hold a connection until then."""
    detail = await accounts.get_vendor(db, vendor_id)
    out = detail_out(detail, await commissions.get(db, vendor_id))
    await db.commit()  # nothing is written: it only gives the connection back
    return out


async def _change(
    action: VendorAction,
    vendor_id: uuid.UUID,
    reason: str | None,
    response: Response,
    background: BackgroundTasks,
    db: AsyncSession,
    accounts: VendorAccountService,
    emails: Emails,
    admin: Reviewer,
    commissions: CommissionService,
    expected: VendorStatus | None = None,
    terms: ApprovalTerms | None = None,
) -> VendorDetailOut:
    no_store(response)
    change = await accounts.change_status(
        db,
        vendor_id,
        admin.id,
        action,
        reason,
        expected=expected,
        terms=terms,
        commissions=commissions,
    )
    emails.queue(background, change.email)  # after the commit: nothing is sent for a rollback
    return await _changed_vendor(db, vendor_id, accounts, commissions)


@router.post("/{vendor_id}/approve")
async def approve_vendor(
    vendor_id: uuid.UUID,
    body: ApproveVendorRequest,
    response: Response,
    background: BackgroundTasks,
    db: Db,
    accounts: Accounts,
    emails: Emails,
    admin: Reviewer,
    commissions: Commissions,
) -> VendorDetailOut:
    """Approves a pending, rejected or suspended vendor, and tells it by email. With
    `commission_bps` the rate is agreed in the same transaction. `409 invalid_status_transition`
    for one that is already approved, or not in `expected_status`; `409 owner_email_unverified` for
    an applicant (a rejected one too) who signed up and has not verified the login email; `422` for
    an `owner_email` other than the one the vendor signed up with, and for a **pending** vendor that
    gave an Instagram or website without `own_work_confirmed: true`."""
    return await _change(
        VendorAction.APPROVE,
        vendor_id,
        body.reason,
        response,
        background,
        db,
        accounts,
        emails,
        admin,
        commissions,
        expected=VendorStatus(body.expected_status) if body.expected_status else None,
        terms=ApprovalTerms(
            body.commission_bps,
            body.agreement_ref,
            body.owner_email,
            bool(body.own_work_confirmed),
        ),
    )


@router.post("/{vendor_id}/request-info")
async def request_vendor_info(
    vendor_id: uuid.UUID,
    body: RequestInfoRequest,
    response: Response,
    background: BackgroundTasks,
    db: Db,
    accounts: Accounts,
    emails: Emails,
    admin: Reviewer,
    commissions: Commissions,
) -> VendorDetailOut:
    """Emails a **pending** applicant a question and records it; the application stays open and
    is listed as `under_review`. `409 invalid_status_transition` otherwise."""
    no_store(response)
    email = await accounts.request_info(db, vendor_id, admin.id, body.message)
    emails.queue(background, email)
    return await _changed_vendor(db, vendor_id, accounts, commissions)


@router.post("/{vendor_id}/reject")
async def reject_vendor(
    vendor_id: uuid.UUID,
    body: ReasonRequest,
    response: Response,
    background: BackgroundTasks,
    db: Db,
    accounts: Accounts,
    emails: Emails,
    admin: Reviewer,
    commissions: Commissions,
) -> VendorDetailOut:
    """Rejects a **pending** vendor (a reason is required, and the vendor is told it). Ends every
    session of the vendor at once. `409 invalid_status_transition` otherwise: an approved vendor
    is suspended, not rejected."""
    return await _change(
        VendorAction.REJECT,
        vendor_id,
        body.reason,
        response,
        background,
        db,
        accounts,
        emails,
        admin,
        commissions,
    )


@router.post("/{vendor_id}/suspend")
async def suspend_vendor(
    vendor_id: uuid.UUID,
    body: ReasonRequest,
    response: Response,
    background: BackgroundTasks,
    db: Db,
    accounts: Accounts,
    emails: Emails,
    admin: Reviewer,
    commissions: Commissions,
) -> VendorDetailOut:
    """Suspends an **approved** vendor (a reason is required, and the vendor is told it). Ends
    every session of the vendor at once: it cannot sign in or refresh, and its access tokens stop
    working immediately. Approving it again reinstates it. `409 invalid_status_transition`
    otherwise."""
    return await _change(
        VendorAction.SUSPEND,
        vendor_id,
        body.reason,
        response,
        background,
        db,
        accounts,
        emails,
        admin,
        commissions,
    )
