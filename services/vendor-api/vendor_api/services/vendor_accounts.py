"""Approving, rejecting and suspending vendor accounts (the admins' side).

A change of status is one transaction: the vendor's status and the reason, who changed it and
when; one audit event (`vendor_status_events`); and the end of every session the vendor's users
have. Then, after it committed, the vendor is told by email.

**The transitions** (anything else is `409 invalid_status_transition`):

| action | from | to | reason |
| --- | --- | --- | --- |
| approve | pending, rejected, suspended | approved | optional |
| reject | pending | rejected | required |
| suspend | approved | suspended | required |

A pending vendor is an application: it is approved or rejected. An approved vendor that must stop
is suspended (it can be reinstated, which is approving again), not rejected. A rejected vendor can
be approved on appeal. A vendor already in the target status is a `409` too, so a double click is
refused rather than writing a second audit event.

**Sessions.** A `rejected` or `suspended` vendor cannot sign in or refresh (the auth rules read
the status on every request), but its refresh tokens would live on and come back if it were
approved again. So rejecting and suspending end every session at once: before the commit (if Redis
is down, the change is rolled back instead of saved with every session alive) and again after it
(a login that read the old status a moment before the commit and finished after the first
revocation). Access tokens already issued stop working at once, because `current_vendor_user`
reads the vendor from the database on every request. That second ending can fail, so approving a
rejected or suspended vendor again ends whatever is left, before its commit: Redis down, nobody is
approved. Approving an applicant ends nothing.

**Asking for more information** keeps the vendor `pending` and records a `pending` to `pending`
event carrying the question; a pending vendor with one is "under review" (#296). No other change
writes such an event, so it needs no status of its own, and signing in is unaffected.

**An unverified email.** An application whose owner signed up but has not verified the login email
is not approved (`409 owner_email_unverified`): the address shown may be somebody else's. An owner
who was invited, or none (a vendor brought over from before), does not stop it. A rejected
applicant is still one, so an appeal follows the same rule (the link in the email works for them
too); a suspended vendor was approved before and is not asked. Every vendor carries
`owner_email_verified`.

**Approving** may set the agreed commission in the same transaction, so a vendor does not go live
without one; the agreement's reference is kept in that commission change's audit detail.

**The reviewer** is an identity-api admin whose id comes from the verified token; the caller passes
it in. It is stored in `vendors.status_changed_by` and on the audit event.
"""

import logging
import uuid
from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime
from enum import StrEnum
from typing import Any, Literal, Protocol

from sqlalchemy import case, exists, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from vendor_api.core.errors import ApiError, FieldProblems
from vendor_api.db.models import (
    ActorType,
    BrandProfile,
    BrandProfileState,
    ChangeSubject,
    CommissionState,
    Product,
    ProductStatus,
    StoreDetails,
    Vendor,
    VendorChangeEvent,
    VendorStatus,
    VendorStatusEvent,
    VendorUser,
    VendorUserRole,
    VendorUserStatus,
)
from vendor_api.services.commission import CommissionService, set_rate
from vendor_api.services.commission import state_condition as commission_state_condition
from vendor_api.services.email import EmailTemplate, OutgoingEmail
from vendor_api.services.indian_formats import is_valid_gstin
from vendor_api.services.outbox import OutboxWriter
from vendor_api.services.publishing_lock import lock_publishing

logger = logging.getLogger("vendor_api.vendor_accounts")

VENDOR_NOT_FOUND = ApiError.kind(404, "vendor_not_found", "Vendor not found")
MAX_PAGE_SIZE = 100


class VendorSort(StrEnum):
    NAME = "name"
    NEWEST = "newest"
    PRODUCTS = "products"


class VendorAction(StrEnum):
    APPROVE = "approve"
    REJECT = "reject"
    SUSPEND = "suspend"


@dataclass(frozen=True)
class Transition:
    sources: frozenset[VendorStatus]
    target: VendorStatus
    reason_required: bool
    ends_sessions: bool
    email: EmailTemplate
    # For the refusal: who this action is for.
    only_for: str


TRANSITIONS: dict[VendorAction, Transition] = {
    VendorAction.APPROVE: Transition(
        frozenset({VendorStatus.PENDING, VendorStatus.REJECTED, VendorStatus.SUSPENDED}),
        VendorStatus.APPROVED,
        reason_required=False,
        ends_sessions=False,
        email=EmailTemplate.VENDOR_APPROVED,
        only_for="a pending, rejected or suspended vendor",
    ),
    VendorAction.REJECT: Transition(
        frozenset({VendorStatus.PENDING}),
        VendorStatus.REJECTED,
        reason_required=True,
        ends_sessions=True,
        email=EmailTemplate.VENDOR_REJECTED,
        only_for="a pending vendor (suspend an approved one)",
    ),
    VendorAction.SUSPEND: Transition(
        frozenset({VendorStatus.APPROVED}),
        VendorStatus.SUSPENDED,
        reason_required=True,
        ends_sessions=True,
        email=EmailTemplate.VENDOR_SUSPENDED,
        only_for="an approved vendor (reject a pending one)",
    ),
}


@dataclass(frozen=True)
class VendorChange:
    vendor: Vendor
    previous: str
    # To send after the commit: nothing is mailed for a change that was rolled back.
    email: OutgoingEmail


@dataclass(frozen=True)
class ApprovalTerms:
    """What an approval may carry besides the reason."""

    commission_bps: int | None = None
    agreement_ref: str | None = None
    owner_email: str | None = None
    own_work_confirmed: bool = False


@dataclass(frozen=True)
class VendorExtras:
    """What a vendor row shows that is not on the vendor itself."""

    city: str | None = None
    sells: str | None = None
    # Products shoppers see now: none unless the vendor is approved.
    live_products: int = 0
    # The latest question to a still-pending applicant; None when nothing was asked.
    info_requested_at: datetime | None = None
    # Whether the owner proved the login email; None when the vendor has no owner.
    owner_email_verified: bool | None = None


@dataclass(frozen=True)
class VendorCounts:
    all: int
    applied: int
    under_review: int
    approved: int
    rejected: int
    suspended: int
    # Vendors whose commission is proposed.
    rate_to_review: int


@dataclass(frozen=True)
class VendorPage:
    items: list[Vendor]
    total: int
    limit: int
    offset: int
    extras: dict[uuid.UUID, VendorExtras]
    # Every vendor by tab, and every city, whatever the filters.
    counts: VendorCounts
    cities: list[str]


@dataclass(frozen=True)
class Check:
    code: Literal["duplicate_contact", "gst_format"]
    ok: bool
    # duplicate_contact: how many other vendors were compared.
    compared: int | None = None
    # gst_format: the number checked.
    value: str | None = None


@dataclass(frozen=True)
class VendorDetail:
    vendor: Vendor
    # The status history, oldest first.
    events: list[VendorStatusEvent]
    extras: VendorExtras
    # The admins' and the brand's commission changes, oldest first.
    commission_events: list[VendorChangeEvent]
    brand_live: bool
    checks: list[Check]
    terms_accepted_at: datetime | None


# Only asking for information writes an event that leaves a vendor pending.
_INFO_REQUEST = (
    VendorStatusEvent.from_status == VendorStatus.PENDING,
    VendorStatusEvent.to_status == VendorStatus.PENDING,
)


def _asked() -> Any:
    return exists().where(VendorStatusEvent.vendor_id == Vendor.id, *_INFO_REQUEST)


def _live_products() -> Any:
    return (
        select(func.count())
        .select_from(Product)
        .where(
            Product.vendor_id == Vendor.id,
            Product.status == ProductStatus.APPROVED,
            Vendor.status == VendorStatus.APPROVED,
        )
        .correlate(Vendor)
        .scalar_subquery()
    )


def _owner(column: Any) -> Any:
    return (
        select(column)
        .where(VendorUser.vendor_id == Vendor.id, VendorUser.role == VendorUserRole.OWNER)
        .correlate(Vendor)
        .limit(1)
        .scalar_subquery()
    )


def _digits(column: Any) -> Any:
    """The last ten digits of a phone number, however it was typed."""
    return func.right(func.regexp_replace(column, r"\D", "", "g"), 10)


def _like(text: str) -> str:
    escaped = text.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
    return f"%{escaped}%"


class SessionEnder(Protocol):
    """What ends a vendor's sessions: `VendorSessions` in the admin app (ADR 0011)."""

    async def end_sessions_of_vendor(self, db: AsyncSession, vendor_id: uuid.UUID) -> int: ...


class VendorAccountService:
    """Lists vendors and changes their status. Commits its own changes."""

    def __init__(
        self,
        sessions: SessionEnder,
        clock: Callable[[], datetime] = lambda: datetime.now(UTC),
        events: OutboxWriter | None = None,
    ) -> None:
        self._sessions = sessions
        self._clock = clock
        self._events = events  # tells the central app about the change, in the same transaction

    # --- Reading ---------------------------------------------------------------------------

    async def list_vendors(
        self,
        db: AsyncSession,
        *,
        status: VendorStatus | None,
        search: str | None,
        limit: int,
        offset: int,
        commission: CommissionState | None = None,
        info_requested: bool | None = None,
        city: str | None = None,
        sort: VendorSort | None = None,
    ) -> VendorPage:
        """Without `sort`, pending vendors come oldest first (the application that has waited
        longest is on top) and any other status, or all, newest first. `info_requested` splits
        the pending ones."""
        conditions: list[Any] = []
        if status is not None:
            conditions.append(Vendor.status == status)
        if info_requested is not None:
            conditions.append(_asked() if info_requested else ~_asked())
        if city is not None:
            conditions.append(
                exists().where(StoreDetails.vendor_id == Vendor.id, StoreDetails.city == city)
            )
        if commission is not None:
            conditions.append(commission_state_condition(commission))
        if search:
            pattern = _like(search.lower())
            conditions.append(
                or_(
                    func.lower(Vendor.name).like(pattern, escape="\\"),
                    func.lower(Vendor.slug).like(pattern, escape="\\"),
                    func.lower(Vendor.email).like(pattern, escape="\\"),
                    func.lower(Vendor.contact_name).like(pattern, escape="\\"),
                    Vendor.phone.like(pattern, escape="\\"),
                )
            )
        order = (
            (Vendor.created_at.asc(), Vendor.id)
            if status == VendorStatus.PENDING
            else (
                Vendor.created_at.desc(),
                Vendor.id,
            )
        )
        by: tuple[Any, ...] = order
        if sort == VendorSort.NAME:
            by = (func.lower(Vendor.name).asc(), Vendor.id)
        elif sort == VendorSort.NEWEST:
            by = (Vendor.created_at.desc(), Vendor.id)
        elif sort == VendorSort.PRODUCTS:
            by = (_live_products().desc(), func.lower(Vendor.name), Vendor.id)
        total = await db.scalar(select(func.count()).select_from(Vendor).where(*conditions))
        rows = await db.scalars(
            select(Vendor)
            .where(*conditions)
            .order_by(*by)
            .limit(limit)
            .offset(offset)
            .execution_options(populate_existing=True)
        )
        items = list(rows)
        return VendorPage(
            items,
            total or 0,
            limit,
            offset,
            extras=await self._extras(db, [v.id for v in items]),
            counts=await self._counts(db),
            cities=await self._cities(db),
        )

    async def _extras(
        self, db: AsyncSession, vendor_ids: list[uuid.UUID]
    ) -> dict[uuid.UUID, VendorExtras]:
        asked_at = (
            select(func.max(VendorStatusEvent.created_at))
            .where(
                VendorStatusEvent.vendor_id == Vendor.id,
                Vendor.status == VendorStatus.PENDING,
                *_INFO_REQUEST,
            )
            .correlate(Vendor)
            .scalar_subquery()
        )
        rows = await db.execute(
            select(
                Vendor.id,
                StoreDetails.city,
                StoreDetails.sells,
                _live_products(),
                asked_at,
                _owner(VendorUser.email_verified_at.is_not(None)),
            )
            .outerjoin(StoreDetails, StoreDetails.vendor_id == Vendor.id)
            .where(Vendor.id.in_(vendor_ids))
        )
        return {
            vendor_id: VendorExtras(city, sells, live, asked, verified)
            for vendor_id, city, sells, live, asked, verified in rows
        }

    async def _counts(self, db: AsyncSession) -> VendorCounts:
        asked = case((_asked(), True), else_=False).label("asked")
        inner = select(Vendor.status, asked).subquery()
        rows = await db.execute(
            select(inner.c.status, inner.c.asked, func.count()).group_by(
                inner.c.status, inner.c.asked
            )
        )
        by: dict[str, int] = {}
        for status, was_asked, number in rows:
            if status == VendorStatus.PENDING:
                status = "under_review" if was_asked else "applied"
            by[status] = by.get(status, 0) + number
        to_review = await db.scalar(
            select(func.count())
            .select_from(Vendor)
            .where(commission_state_condition(CommissionState.PROPOSED))
        )
        return VendorCounts(
            all=sum(by.values()),
            applied=by.get("applied", 0),
            under_review=by.get("under_review", 0),
            approved=by.get(VendorStatus.APPROVED, 0),
            rejected=by.get(VendorStatus.REJECTED, 0),
            suspended=by.get(VendorStatus.SUSPENDED, 0),
            rate_to_review=to_review or 0,
        )

    async def _cities(self, db: AsyncSession) -> list[str]:
        rows = await db.scalars(
            select(StoreDetails.city).where(StoreDetails.city.is_not(None)).distinct()
        )
        return sorted((city for city in rows if city), key=str.lower)

    async def get_vendor(self, db: AsyncSession, vendor_id: uuid.UUID) -> VendorDetail:
        vendor = await db.scalar(
            select(Vendor).where(Vendor.id == vendor_id).execution_options(populate_existing=True)
        )
        if vendor is None:
            raise VENDOR_NOT_FOUND
        events = await db.scalars(
            select(VendorStatusEvent)
            .where(VendorStatusEvent.vendor_id == vendor_id)
            .order_by(VendorStatusEvent.id)
            .execution_options(populate_existing=True)
        )
        changes = await db.scalars(
            select(VendorChangeEvent)
            .where(
                VendorChangeEvent.vendor_id == vendor_id,
                VendorChangeEvent.subject == ChangeSubject.COMMISSION,
            )
            .order_by(VendorChangeEvent.id)
            .execution_options(populate_existing=True)
        )
        published = await db.scalar(
            select(
                exists().where(
                    BrandProfile.vendor_id == vendor_id,
                    BrandProfile.state == BrandProfileState.PUBLISHED,
                )
            )
        )
        terms_accepted_at = await db.scalar(
            select(VendorUser.terms_accepted_at).where(
                VendorUser.vendor_id == vendor_id, VendorUser.role == VendorUserRole.OWNER
            )
        )
        extras = await self._extras(db, [vendor_id])
        return VendorDetail(
            vendor,
            list(events),
            extras=extras[vendor_id],
            commission_events=list(changes),
            # A suspended vendor's page is hidden from the app.
            brand_live=bool(published) and vendor.status == VendorStatus.APPROVED,
            checks=await self._checks(db, vendor),
            terms_accepted_at=terms_accepted_at,
        )

    async def _checks(self, db: AsyncSession, vendor: Vendor) -> list[Check]:
        """The automatic checks vendor-api can make. Whether the link shows their own work is the
        reviewer's to say (`own_work_confirmed` on approve); there is no blocked-sellers list."""
        others = Vendor.id != vendor.id
        compared = await db.scalar(select(func.count()).select_from(Vendor).where(others))
        same = [Vendor.email == vendor.email]
        phone = "".join(c for c in vendor.phone if c.isdigit())[-10:]
        if phone:
            same.append(_digits(Vendor.phone) == phone)
        duplicate = await db.scalar(select(exists().where(others, or_(*same))))
        checks = [Check("duplicate_contact", not duplicate, compared=compared or 0)]
        gstin = await db.scalar(
            select(StoreDetails.gstin).where(StoreDetails.vendor_id == vendor.id)
        )
        if gstin:
            checks.append(Check("gst_format", is_valid_gstin(gstin), value=gstin))
        return checks

    # --- Asking for more information --------------------------------------------------------

    async def request_info(
        self, db: AsyncSession, vendor_id: uuid.UUID, admin_id: uuid.UUID, message: str
    ) -> OutgoingEmail:
        """Records the question on a pending application and returns the email that asks it."""
        try:
            vendor = await self._locked(db, vendor_id)
            if vendor.status != VendorStatus.PENDING:
                raise ApiError(
                    409,
                    "invalid_status_transition",
                    f"This vendor is {vendor.status}. You can ask only an applicant for more",
                )
            db.add(
                VendorStatusEvent(
                    vendor_id=vendor.id,
                    from_status=VendorStatus.PENDING,
                    to_status=VendorStatus.PENDING,
                    actor_type=ActorType.ADMIN,
                    actor_id=admin_id,
                    reason=message,
                )
            )
            email = OutgoingEmail(
                to=vendor.email,
                template=EmailTemplate.VENDOR_INFO_REQUESTED,
                context={"vendor_name": vendor.name, "message": message},
            )
            await db.commit()
        except BaseException:
            await db.rollback()
            raise
        return email

    async def _locked(self, db: AsyncSession, vendor_id: uuid.UUID) -> Vendor:
        """The vendor, locked against every other change of it, but not against rows that point at
        it (`FOR NO KEY UPDATE`). A seller's request locks a product and then writes a review or an
        event of the vendor: waiting for this lock there, while a suspension waits for the product,
        would be a deadlock."""
        vendor = await db.scalar(
            select(Vendor)
            .where(Vendor.id == vendor_id)
            .with_for_update(key_share=True)
            .execution_options(populate_existing=True)
        )
        if vendor is None:
            raise VENDOR_NOT_FOUND
        return vendor

    # --- Changing the status ---------------------------------------------------------------

    async def change_status(
        self,
        db: AsyncSession,
        vendor_id: uuid.UUID,
        admin_id: uuid.UUID,
        action: VendorAction,
        reason: str | None,
        *,
        expected: VendorStatus | None = None,
        terms: ApprovalTerms | None = None,
        commissions: CommissionService | None = None,
    ) -> VendorChange:
        rule = TRANSITIONS[action]
        reason = (reason or "").strip() or None
        if rule.reason_required and reason is None:
            raise ApiError(422, "reason_required", f"A reason is required to {action.value}")
        try:
            vendor = await self._locked(db, vendor_id)
            if expected is not None and vendor.status != expected:
                raise ApiError(
                    409,
                    "invalid_status_transition",
                    f"This vendor is {vendor.status} now, not {expected}",
                )
            if vendor.status not in rule.sources:
                raise ApiError(
                    409,
                    "invalid_status_transition",
                    f"This vendor is {vendor.status}. You can {action.value} only {rule.only_for}",
                )
            if action is VendorAction.APPROVE and vendor.status != VendorStatus.SUSPENDED:
                await self._require_proven_email(db, vendor.id)
            email_sent = (terms.owner_email or "").strip().lower() if terms else ""
            if email_sent and email_sent != vendor.email:
                raise FieldProblems(
                    {
                        "owner_email": "The login email cannot be changed here yet. "
                        "Approve with the email they signed up with."
                    },
                    kind="owner_email_change_unsupported",
                )
            # Asked of an application with a link only, and stored only when asked (#438).
            own_work = None
            if (
                action is VendorAction.APPROVE
                and vendor.status == VendorStatus.PENDING
                and await self._gave_a_link(db, vendor)
            ):
                if terms is None or not terms.own_work_confirmed:
                    raise FieldProblems(
                        {
                            "own_work_confirmed": "Confirm that the Instagram or website shows "
                            "their own work."
                        },
                        kind="own_work_unconfirmed",
                    )
                own_work = True
            previous = vendor.status
            now = self._clock()
            vendor.status = rule.target
            vendor.status_reason = reason
            vendor.status_changed_at = now
            vendor.status_changed_by = admin_id
            await db.flush()
            audit = VendorStatusEvent(
                vendor_id=vendor.id,
                from_status=previous,
                to_status=rule.target,
                actor_type=ActorType.ADMIN,
                actor_id=admin_id,
                reason=reason,
                own_work_confirmed=own_work,
            )
            db.add(audit)
            await db.flush()
            if terms is not None and terms.commission_bps is not None:
                if commissions is None:
                    raise RuntimeError("approving with a rate needs the commission service")
                rate = terms.commission_bps
                await commissions.apply(
                    db,
                    vendor.id,
                    "set",
                    ActorType.ADMIN,
                    admin_id,
                    lambda current, rules: set_rate(current, rate, None, rules),
                    {"agreement_ref": terms.agreement_ref} if terms.agreement_ref else None,
                )
            if self._events is not None:
                await self._tell_central_app(
                    self._events, db, vendor, audit.id, action, reason, now
                )
            # Also when a suspended or rejected vendor comes back: ending their sessions then
            # may have missed one (Redis failed after that commit), and it must not return.
            returning = previous in (VendorStatus.REJECTED, VendorStatus.SUSPENDED)
            if rule.ends_sessions or returning:
                # Before the commit: if Redis is down this raises and the change is rolled back.
                await self._sessions.end_sessions_of_vendor(db, vendor.id)
            context: dict[str, object] = {"vendor_name": vendor.name}
            if rule.reason_required:
                context["reason"] = reason
            email = OutgoingEmail(to=vendor.email, template=rule.email, context=context)
            await db.commit()
        except BaseException:
            await db.rollback()
            raise
        if rule.ends_sessions:
            try:
                # And after it, for a login that read the old status and finished in between.
                await self._sessions.end_sessions_of_vendor(db, vendor.id)
            except Exception:
                # The change is committed and refreshing is refused for the new status anyway.
                logger.warning("could not end the sessions of vendor %s again", vendor.id)
        return VendorChange(vendor, previous, email)

    @staticmethod
    async def _gave_a_link(db: AsyncSession, vendor: Vendor) -> bool:
        """Whether the application shows an Instagram or website: the store details' one, else
        the one given at sign-up, as the admin's page reads it."""
        saved = await db.scalar(
            select(StoreDetails.instagram_or_website).where(StoreDetails.vendor_id == vendor.id)
        )
        return bool(saved or vendor.website_or_instagram)

    @staticmethod
    async def _require_proven_email(db: AsyncSession, vendor_id: uuid.UUID) -> None:
        unproven = await db.scalar(
            select(VendorUser.id).where(
                VendorUser.vendor_id == vendor_id,
                VendorUser.role == VendorUserRole.OWNER,
                VendorUser.status == VendorUserStatus.ACTIVE,
                VendorUser.email_verified_at.is_(None),
            )
        )
        if unproven is not None:
            raise ApiError(
                409,
                "owner_email_unverified",
                "The owner has not verified their email yet. Approve them once they have",
            )

    @staticmethod
    async def _tell_central_app(
        events: OutboxWriter,
        db: AsyncSession,
        vendor: Vendor,
        audit_id: int,
        action: VendorAction,
        reason: str | None,
        at: datetime,
    ) -> None:
        """Writes the outbox events of a status change, in the change's own transaction: the
        status event first, then what the change does to what is shown. Suspending hides the
        vendor's page and products; rejecting does the same for anything that was published;
        approving shows what the suspension hid and what was approved while the vendor waited."""
        await lock_publishing(db, [vendor.id])
        await events.vendor_status_changed(db, vendor, audit_id, vendor.status, reason, at)
        if action is VendorAction.SUSPEND:
            await events.unpublish_vendor(db, vendor.id, "vendor_suspended", at)
        elif action is VendorAction.REJECT:
            await events.unpublish_vendor(db, vendor.id, "rejected_after_publish", at)
        else:
            await events.republish_vendor(db, vendor.id, at)
            await events.commission_changed(db, vendor.id)  # a rate agreed while it waited
