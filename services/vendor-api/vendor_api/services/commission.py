"""Per-brand commission (#265, spec section 6). There is no default rate anywhere.

    not_set --propose--> proposed --approve--> agreed
                         proposed --send back (note)--> sent_back --propose--> proposed
    any state --set (admin)--> agreed
    agreed --propose--> proposed   (the agreed rate stays in force until the new one is approved)

The steps are pure functions on `Terms` and `Rules`, so they are tested without a database;
`CommissionService` locks the vendor's row, reads the rules, applies one, stores it and audits the
change in `vendor_change_events` in the same transaction. Approving names the proposal the
reviewer saw, so a brand that changes its proposal meanwhile gets it reviewed again
(`409 commission_changed`) instead of approved unseen. The admin is always the token's subject.

What a rate may be (the highest rate and its precision) is business's decision, kept in the one
row of `commission_rules` (#351), read once per request. Every new rate is checked against it:
proposed, approved or set. A stored rate the rules no longer allow is still read and shown.

A rate that is approved or set writes `vendor.commission_changed` to the outbox in the same
transaction (ADR 0003, #455), once the vendor is approved.
"""

import uuid
from collections.abc import Callable
from dataclasses import dataclass, replace
from datetime import datetime

from sqlalchemy import ColumnElement, exists, select
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession

from vendor_api.core.errors import ApiError, FieldProblems
from vendor_api.db.models import (
    COMMISSION_NOTE_MAX,
    ActorType,
    ChangeSubject,
    Commission,
    CommissionRules,
    CommissionState,
    Vendor,
    VendorChangeEvent,
    VendorStatus,
)
from vendor_api.services.outbox import OutboxWriter
from vendor_api.services.publishing_lock import lock_publishing

NOTE_MIN = 10


@dataclass(frozen=True)
class Terms:
    state: str
    agreed_bps: int | None
    proposed_bps: int | None
    note: str | None


NOT_SET = Terms(CommissionState.NOT_SET, None, None, None)

DECIMALS = {1: 2, 10: 1, 100: 0}


def percent_text(bps: int) -> str:
    """1200 -> "12%", 1250 -> "12.5%", 1225 -> "12.25%": exact, with no float in between."""
    whole, part = divmod(bps, 100)
    return f"{whole}%" if part == 0 else f"{whole}.{part:02d}".rstrip("0") + "%"


@dataclass(frozen=True)
class Rules:
    """What a rate may be now (`commission_rules`): a whole number of basis points from 0 to
    `max_bps`, and a multiple of `step_bps` (1: two decimals of a percent, 10: one, 100: none)."""

    max_bps: int
    step_bps: int

    @property
    def decimals(self) -> int:
        return DECIMALS[self.step_bps]

    def allows(self, rate: int) -> bool:
        # bool is an int in Python; the request models refuse it, this keeps the rule honest too.
        return (
            not isinstance(rate, bool) and 0 <= rate <= self.max_bps and rate % self.step_bps == 0
        )

    def describe(self) -> str:
        """The rule in words, for messages: "from 0% to 40%, with up to 2 decimals"."""
        span = f"from 0% to {percent_text(self.max_bps)}"
        if self.decimals == 0:
            return f"{span}, in whole numbers"
        return f"{span}, with up to {self.decimals} decimal{'s' if self.decimals > 1 else ''}"

    def message(self) -> str:
        return f"Enter a commission {self.describe()}."


# One step of the state machine, with its arguments bound; it gets the rules in force.
Step = Callable[[Terms, Rules], Terms]


class CommissionRuleError(Exception):
    """A rule the request broke: `status` 422 for a bad value (on `field`), 409 for a state that
    does not allow the step."""

    def __init__(self, status: int, code: str, message: str, field: str | None = None) -> None:
        super().__init__(message)
        self.status, self.code, self.message, self.field = status, code, message, field


def _rule_broken(rate: int, rules: Rules) -> str | None:
    """The code of the rule `rate` breaks: `rate_range` or `rate_precision`; None when allowed."""
    if rules.allows(rate):
        return None
    if isinstance(rate, bool) or not 0 <= rate <= rules.max_bps:
        return "rate_range"
    return "rate_precision"


def _check_rate(rate: int, field: str, rules: Rules) -> None:
    code = _rule_broken(rate, rules)
    if code is not None:
        raise CommissionRuleError(422, code, rules.message(), field)


def _clean_note(note: str | None, *, required: bool) -> str | None:
    text = (note or "").strip()
    if required and len(text) < NOTE_MIN:
        raise CommissionRuleError(
            422,
            "note_length",
            f"Write at least {NOTE_MIN} characters so the brand knows what to propose.",
            "note",
        )
    if len(text) > COMMISSION_NOTE_MAX:
        raise CommissionRuleError(
            422, "note_length", f"Keep the note to {COMMISSION_NOTE_MAX} characters.", "note"
        )
    return text or None


def propose(terms: Terms, rate_bps: int, rules: Rules) -> Terms:
    _check_rate(rate_bps, "rate_bps", rules)
    if terms.agreed_bps is not None and rate_bps == terms.agreed_bps:
        raise CommissionRuleError(
            422, "same_as_agreed", "That is already your agreed rate.", "rate_bps"
        )
    return Terms(CommissionState.PROPOSED, terms.agreed_bps, rate_bps, None)


def _waiting(terms: Terms) -> int:
    if terms.state != CommissionState.PROPOSED or terms.proposed_bps is None:
        raise CommissionRuleError(409, "no_proposal", "There is no proposed rate waiting.")
    return terms.proposed_bps


def approve(terms: Terms, seen_proposed_bps: int, rules: Rules) -> Terms:
    proposed = _waiting(terms)
    if proposed != seen_proposed_bps:
        raise CommissionRuleError(
            409,
            "commission_changed",
            "The brand changed its proposal since you looked. Review it again.",
        )
    # Proposed before the rules changed: agreeing it would be a new rate they do not allow.
    code = _rule_broken(proposed, rules)
    if code is not None:
        raise CommissionRuleError(
            422,
            code,
            f"The rules now allow a commission {rules.describe()}, and this proposal is not. "
            "Send it back, or set a rate.",
            "proposed_bps",
        )
    return Terms(CommissionState.AGREED, proposed, None, None)


def send_back(terms: Terms, note: str) -> Terms:
    _waiting(terms)
    return replace(terms, state=CommissionState.SENT_BACK, note=_clean_note(note, required=True))


def set_rate(terms: Terms, rate_bps: int, note: str | None, rules: Rules) -> Terms:
    _check_rate(rate_bps, "commission_bps", rules)
    return Terms(CommissionState.AGREED, rate_bps, None, _clean_note(note, required=False))


# --- storing ---------------------------------------------------------------------------------


@dataclass(frozen=True)
class CommissionView:
    state: str
    agreed_bps: int | None
    proposed_bps: int | None
    note: str | None
    updated_at: datetime | None
    # The rules a new rate must follow now (the stored ones may predate them).
    rules: Rules


def view_of(row: Commission | None, rules: Rules) -> CommissionView:
    if row is None:
        return CommissionView(CommissionState.NOT_SET, None, None, None, None, rules)
    return CommissionView(
        row.state, row.agreed_bps, row.proposed_bps, row.note, row.updated_at, rules
    )


RULES_MISSING = "commission_rules has no row: run `alembic upgrade head` (migration 0025 seeds it)"


async def read_rules(db: AsyncSession) -> Rules:
    """The one row of `commission_rules`. Its absence is a broken database, not a default."""
    found = (
        await db.execute(select(CommissionRules.max_bps, CommissionRules.step_bps))
    ).one_or_none()
    if found is None:
        raise RuntimeError(RULES_MISSING)
    return Rules(found.max_bps, found.step_bps)


def _terms(row: Commission) -> Terms:
    return Terms(row.state, row.agreed_bps, row.proposed_bps, row.note)


def _summary(terms: Terms) -> dict[str, object]:
    return {
        "state": terms.state,
        "agreed_bps": terms.agreed_bps,
        "proposed_bps": terms.proposed_bps,
    }


VENDOR_NOT_FOUND = ApiError.kind(404, "vendor_not_found", "Vendor not found")
VENDOR_NOT_ELIGIBLE = ApiError.kind(
    409, "vendor_not_eligible", "This application was rejected: there is no rate to agree."
)


def as_http(error: CommissionRuleError) -> Exception:
    if error.status == 422 and error.field:
        return FieldProblems({error.field: error.message}, kind=error.code)
    return ApiError(error.status, error.code, error.message)


class CommissionService:
    def __init__(self, writer: OutboxWriter | None = None) -> None:
        self._writer = writer or OutboxWriter(True)

    async def get(self, db: AsyncSession, vendor_id: uuid.UUID) -> CommissionView:
        row = await db.scalar(
            select(Commission)
            .where(Commission.vendor_id == vendor_id)
            .execution_options(populate_existing=True)
        )
        return view_of(row, await read_rules(db))

    async def views(
        self, db: AsyncSession, vendor_ids: list[uuid.UUID]
    ) -> dict[uuid.UUID, CommissionView]:
        rules = await read_rules(db)
        rows = await db.scalars(select(Commission).where(Commission.vendor_id.in_(vendor_ids)))
        found = {row.vendor_id: view_of(row, rules) for row in rows}
        return {vendor_id: found.get(vendor_id, view_of(None, rules)) for vendor_id in vendor_ids}

    async def _locked(self, db: AsyncSession, vendor_id: uuid.UUID) -> Commission:
        await db.execute(
            insert(Commission)
            .values(vendor_id=vendor_id, state=CommissionState.NOT_SET)
            .on_conflict_do_nothing()
        )
        row = await db.scalar(
            select(Commission)
            .where(Commission.vendor_id == vendor_id)
            .with_for_update()
            .execution_options(populate_existing=True)
        )
        if row is None:  # inserted above if it was missing
            raise RuntimeError("commission row vanished")
        return row

    async def _change(
        self,
        db: AsyncSession,
        vendor_id: uuid.UUID,
        action: str,
        actor_type: ActorType,
        actor_id: uuid.UUID,
        step: Step,
    ) -> CommissionView:
        await self.apply(db, vendor_id, action, actor_type, actor_id, step)
        await db.commit()
        return await self.get(db, vendor_id)

    async def apply(
        self,
        db: AsyncSession,
        vendor_id: uuid.UUID,
        action: str,
        actor_type: ActorType,
        actor_id: uuid.UUID,
        step: Step,
        extra: dict[str, object] | None = None,
    ) -> None:
        """One step on the vendor's locked commission row, with its audit event, in the caller's
        transaction (nothing is committed). `extra` is added to the event's detail."""
        row = await self._locked(db, vendor_id)
        before = _terms(row)
        rules = await read_rules(db)
        try:
            after = step(before, rules)
        except CommissionRuleError as error:
            raise as_http(error) from None
        row.state, row.agreed_bps = after.state, after.agreed_bps
        row.proposed_bps, row.note = after.proposed_bps, after.note
        db.add(
            VendorChangeEvent(
                vendor_id=vendor_id,
                subject=ChangeSubject.COMMISSION,
                action=action,
                actor_type=actor_type,
                actor_id=actor_id,
                detail={
                    "from": _summary(before),
                    "to": _summary(after),
                    "note": after.note,
                    **(extra or {}),
                },
            )
        )
        if after.state == CommissionState.AGREED:  # approved or set
            await db.flush()
            await self._writer.commission_changed(db, vendor_id)

    async def propose(
        self, db: AsyncSession, vendor_id: uuid.UUID, user_id: uuid.UUID, rate_bps: int
    ) -> CommissionView:
        return await self._change(
            db,
            vendor_id,
            "proposed",
            ActorType.VENDOR,
            user_id,
            lambda terms, rules: propose(terms, rate_bps, rules),
        )

    async def _eligible_vendor(self, db: AsyncSession, vendor_id: uuid.UUID) -> None:
        """Locks the vendor's row, then its publishing lock (the order of a status change), until
        the decision commits: the rate is published by the status read here."""
        status = await db.scalar(
            select(Vendor.status).where(Vendor.id == vendor_id).with_for_update(key_share=True)
        )
        if status is None:
            raise VENDOR_NOT_FOUND
        await lock_publishing(db, [vendor_id])
        if status == VendorStatus.REJECTED:
            raise VENDOR_NOT_ELIGIBLE

    async def decide(
        self,
        db: AsyncSession,
        vendor_id: uuid.UUID,
        admin_id: uuid.UUID,
        action: str,
        step: Step,
    ) -> CommissionView:
        await self._eligible_vendor(db, vendor_id)
        return await self._change(db, vendor_id, action, ActorType.ADMIN, admin_id, step)

    async def admin_view(self, db: AsyncSession, vendor_id: uuid.UUID) -> CommissionView:
        if not await db.scalar(select(exists().where(Vendor.id == vendor_id))):
            raise VENDOR_NOT_FOUND
        return await self.get(db, vendor_id)


def state_condition(state: CommissionState) -> ColumnElement[bool]:
    """A WHERE clause on `vendors` for "its commission is in `state`" (no row is `not_set`)."""
    if state == CommissionState.NOT_SET:
        return ~exists().where(
            Commission.vendor_id == Vendor.id, Commission.state != CommissionState.NOT_SET
        )
    return exists().where(Commission.vendor_id == Vendor.id, Commission.state == state)
