"""The review queue for reviewers: what is waiting, what exactly changed, and the decision.

Part of the admin group (`/v1/admin/*`, identity-api tokens only, role `vendor_reviewer` or
`super_admin`): the router-level dependency in `api/admin.py` protects every route here. Reviewers
see every vendor's submissions, so there is no vendor scoping. The reviewer who decides is
always the token's `sub` (`Reviewer.id`), never anything in the request.
"""

import uuid
from datetime import datetime
from typing import Annotated, Any, Literal, cast

from fastapi import APIRouter, Depends, Query, Request, Response
from pydantic import BaseModel, ConfigDict, Field, field_validator
from sqlalchemy.ext.asyncio import AsyncSession

from vendor_api.api.admin import AdminRequest, Reviewer, reviewer_dependency
from vendor_api.api.common import no_store
from vendor_api.core.validation import DatabaseText
from vendor_api.db.models import Review, ReviewEvent, ReviewReasonCode, ReviewStatus, ReviewSubject
from vendor_api.db.session import get_session
from vendor_api.services.review_decisions import ReviewDecisionService
from vendor_api.services.review_queue import (
    MAX_PAGE_SIZE,
    ReviewDetail,
    ReviewQueueService,
    ReviewRow,
    Version,
)

router = APIRouter(
    prefix="/admin/reviews", tags=["admin-reviews"], dependencies=[Depends(reviewer_dependency)]
)

Db = Annotated[AsyncSession, Depends(get_session)]


def get_review_queue(request: Request) -> ReviewQueueService:
    return cast(ReviewQueueService, request.app.state.review_queue)


Queue = Annotated[ReviewQueueService, Depends(get_review_queue)]


def get_review_decisions(request: Request) -> ReviewDecisionService:
    return cast(ReviewDecisionService, request.app.state.review_decisions)


Decisions = Annotated[ReviewDecisionService, Depends(get_review_decisions)]


class ApproveReviewRequest(AdminRequest):
    model_config = ConfigDict(json_schema_extra={"examples": [{"version": 3}]})

    # The version the reviewer looked at (`content.version` of the review). If the submission is
    # no longer that version, the decision is refused with 409 instead of approving something
    # the reviewer did not see.
    version: int = Field(ge=1)


class RejectReviewRequest(ApproveReviewRequest):
    model_config = ConfigDict(
        json_schema_extra={
            "examples": [
                {
                    "version": 3,
                    "reason": "The logo is too small to read. Upload a larger one.",
                    "reason_code": "brand_images",
                }
            ]
        }
    )

    # Why. The vendor sees it. Required: a blank or whitespace-only reason is a 422.
    reason: DatabaseText = Field(min_length=1, max_length=2000)
    # What kind of problem it is, from a fixed list. Optional; the vendor sees it with the reason.
    reason_code: ReviewReasonCode | None = None

    @field_validator("reason", mode="before")
    @classmethod
    def _trim(cls, value: object) -> object:
        return value.strip() if isinstance(value, str) else value


MAX_BULK = 100


class BulkReviewItem(ApproveReviewRequest):
    review_id: uuid.UUID


class BulkApproveRequest(AdminRequest):
    model_config = ConfigDict(
        json_schema_extra={
            "examples": [
                {"reviews": [{"review_id": "9f1c2b9e-6f3a-4b7e-9d0a-1c2d3e4f5a6b", "version": 1}]}
            ]
        }
    )

    # Each review once, with the version the reviewer saw.
    reviews: list[BulkReviewItem] = Field(min_length=1, max_length=MAX_BULK)

    @field_validator("reviews")
    @classmethod
    def _once(cls, reviews: list[BulkReviewItem]) -> list[BulkReviewItem]:
        if len({item.review_id for item in reviews}) != len(reviews):
            raise ValueError("List each review only once.")
        return reviews


class BulkResultOut(BaseModel):
    review_id: uuid.UUID
    outcome: Literal["approved", "failed"]
    # Why it failed: `review_not_found`, `review_already_decided`, `stale_review`,
    # `vendor_not_active`, `not_a_product_review` or `internal_error`; null when approved.
    code: str | None
    message: str | None
    # When it was approved; null when it failed.
    at: datetime | None


class BulkApproveOut(BaseModel):
    results: list[BulkResultOut]


class ReviewVendorOut(BaseModel):
    id: uuid.UUID
    name: str
    slug: str
    status: str


class AdminReviewOut(BaseModel):
    id: uuid.UUID
    subject: str
    status: str
    vendor: ReviewVendorOut
    submitted_by: uuid.UUID
    submitted_by_email: str
    submitted_at: datetime
    # The version under review: a brand profile version, or a product revision.
    version: int
    # The brand name, or the product title.
    title: str
    product_id: uuid.UUID | None
    sku: str | None
    # Set once decided.
    reviewer_id: uuid.UUID | None
    decided_at: datetime | None
    reason: str | None
    # The kind of problem, when the reviewer picked one.
    reason_code: str | None


class ReviewPageOut(BaseModel):
    items: list[AdminReviewOut]
    total: int
    limit: int
    offset: int


class EventOut(BaseModel):
    action: str
    actor_type: str
    actor_id: uuid.UUID | None
    reason: str | None
    # What a decision changed: the thing reviewed before and after (null for a submission).
    detail: dict[str, Any] | None
    created_at: datetime


class ChangeOut(BaseModel):
    # A field of the content (`tagline`, `categories`, `logo`, ...). For a product also
    # `variants[<sku>]` (a whole variant added or removed), `variants[<sku>].<field>` and
    # `images[<position>]`.
    field: str
    before: Any
    after: Any


class VersionOut(BaseModel):
    version: int
    published_at: datetime | None
    content: dict[str, Any]


class ReviewDetailOut(AdminReviewOut):
    events: list[EventOut]
    # The version under review, in full.
    content: VersionOut
    # What it is compared with: the last version that went live before it (null for a first
    # submission, when every field with a value is a change).
    base: VersionOut | None
    # Exactly the fields that differ between `base` and `content`; unchanged fields are absent.
    changes: list[ChangeOut]
    # How many reviews of the same product (or the vendor's brand page) were rejected before this
    # one was submitted; 0 for a first submission.
    resubmission: int


def review_out(row: ReviewRow) -> dict[str, Any]:
    review: Review = row.review
    return {
        "id": review.id,
        "subject": review.subject,
        "status": review.status,
        "vendor": ReviewVendorOut(
            id=review.vendor_id,
            name=row.vendor_name,
            slug=row.vendor_slug,
            status=row.vendor_status,
        ),
        "submitted_by": review.submitted_by,
        "submitted_by_email": row.submitted_by_email,
        "submitted_at": review.submitted_at,
        "version": row.version,
        "title": row.title,
        "product_id": row.product_id,
        "sku": row.sku,
        "reviewer_id": review.reviewer_id,
        "decided_at": review.decided_at,
        "reason": review.reason,
        "reason_code": review.reason_code,
    }


def _version(version: Version) -> VersionOut:
    return VersionOut(
        version=version.version, published_at=version.published_at, content=version.content
    )


def _event(event: ReviewEvent) -> EventOut:
    return EventOut(
        action=event.action,
        actor_type=event.actor_type,
        actor_id=event.actor_id,
        reason=event.reason,
        detail=event.detail,
        created_at=event.created_at,
    )


def detail_out(detail: ReviewDetail) -> ReviewDetailOut:
    return ReviewDetailOut(
        **review_out(detail.row),
        events=[_event(e) for e in detail.events],
        content=_version(detail.content),
        base=_version(detail.base) if detail.base is not None else None,
        changes=[ChangeOut(field=c.field, before=c.before, after=c.after) for c in detail.changes],
        resubmission=detail.resubmission,
    )


@router.get("")
async def list_reviews(
    response: Response,
    db: Db,
    queue: Queue,
    status: Annotated[
        Literal["pending", "approved", "rejected", "withdrawn", "all"],
        Query(description="`pending` (default), `approved`, `rejected`, `withdrawn` or `all`"),
    ] = "pending",
    subject: Annotated[ReviewSubject | None, Query()] = None,
    vendor_id: Annotated[uuid.UUID | None, Query()] = None,
    limit: Annotated[int, Query(ge=1, le=MAX_PAGE_SIZE)] = 25,
    offset: Annotated[int, Query(ge=0, le=100_000)] = 0,
) -> ReviewPageOut:
    """The queue: what vendors have submitted, filterable and paged. Pending reviews come oldest
    first, so the one that has waited longest is on top; other statuses come newest first.

    No screen calls this (Shazlo One reads `/v1/admin/queue`): it is for the CI end-to-end job
    and for operators following the runbooks, who find the review to approve with it."""
    no_store(response)
    page = await queue.list_reviews(
        db,
        status=None if status == "all" else ReviewStatus(status),
        subject=subject,
        vendor_id=vendor_id,
        limit=limit,
        offset=offset,
    )
    return ReviewPageOut(
        items=[AdminReviewOut(**review_out(row)) for row in page.items],
        total=page.total,
        limit=page.limit,
        offset=page.offset,
    )


@router.post("/bulk-approve")
async def approve_reviews(
    body: BulkApproveRequest,
    response: Response,
    db: Db,
    decisions: Decisions,
    admin: Reviewer,
) -> BulkApproveOut:
    """Approves up to 100 pending **product** reviews. Each is its own transaction with the same
    rules, audit event and publishing as approving it alone, so one that fails neither undoes nor
    stops the others: the answer is `200` with a result per review, in the order sent."""
    no_store(response)
    results = await decisions.approve_many(
        db, [(item.review_id, item.version) for item in body.reviews], admin.id
    )
    return BulkApproveOut(
        results=[
            BulkResultOut(
                review_id=r.review_id,
                outcome="approved" if r.code is None else "failed",
                code=r.code,
                message=r.message,
                at=r.at,
            )
            for r in results
        ]
    )


@router.get("/{review_id}")
async def get_review(
    review_id: uuid.UUID, response: Response, db: Db, queue: Queue
) -> ReviewDetailOut:
    """One review with the version under review, the version it is compared with, **the fields
    that changed**, and its audit trail."""
    no_store(response)
    return detail_out(await queue.get_review(db, review_id))


@router.post("/{review_id}/approve")
async def approve_review(
    review_id: uuid.UUID,
    body: ApproveReviewRequest,
    response: Response,
    db: Db,
    queue: Queue,
    decisions: Decisions,
    admin: Reviewer,
) -> ReviewDetailOut:
    """Approves a pending review: a brand profile version becomes the published one (the old one
    is superseded), a product revision becomes the live revision. All in one transaction, with one
    audit event naming the reviewer from the token and what changed. `409 stale_review` if the
    submission is not the `version` the reviewer saw (or is no longer waiting, or a newer profile
    version is already live); `409 review_already_decided` if it was decided first.
    `422 price_range_required` for a brand page whose prices are not both above 0 with the highest
    not below the lowest (`details` names the fields): send it back instead."""
    no_store(response)
    await decisions.approve(db, review_id, admin.id, body.version)
    return detail_out(await queue.get_review(db, review_id))


@router.post("/{review_id}/reject")
async def reject_review(
    review_id: uuid.UUID,
    body: RejectReviewRequest,
    response: Response,
    db: Db,
    queue: Queue,
    decisions: Decisions,
    admin: Reviewer,
) -> ReviewDetailOut:
    """Rejects a pending review. A reason is required (`422` without one) and the vendor sees it.
    Same `409`s as approving. A live product stays live: only the rejected revision is turned
    down."""
    no_store(response)
    await decisions.reject(db, review_id, admin.id, body.version, body.reason, body.reason_code)
    return detail_out(await queue.get_review(db, review_id))
