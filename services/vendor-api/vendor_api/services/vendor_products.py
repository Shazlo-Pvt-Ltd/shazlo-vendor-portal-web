"""A vendor's products as a reviewer sees them on the vendor page (#296). Read only."""

import uuid
from dataclasses import dataclass
from datetime import datetime
from typing import Any

from sqlalchemy import and_, case, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from vendor_api.db.models import (
    Asset,
    Product,
    ProductImage,
    ProductRevision,
    ProductRevisionVariant,
    ProductStatus,
    Review,
    ReviewStatus,
    ReviewSubject,
    Vendor,
)
from vendor_api.services.products import NAMED_ANGLES, TRYON_REQUIRED
from vendor_api.services.vendor_accounts import VENDOR_NOT_FOUND


@dataclass(frozen=True)
class VendorProduct:
    id: uuid.UUID
    title: str
    status: str
    price_paise: int | None
    thumbnail_url: str | None
    submitted_at: datetime | None
    photos_missing: int
    # The waiting review and the version it is about: what approving it takes.
    review_id: uuid.UUID | None
    version: int | None


@dataclass(frozen=True)
class VendorProductPage:
    items: list[VendorProduct]
    total: int


class VendorProductService:
    async def list_products(
        self, db: AsyncSession, vendor_id: uuid.UUID, *, limit: int, offset: int
    ) -> VendorProductPage:
        if await db.scalar(select(Vendor.id).where(Vendor.id == vendor_id)) is None:
            raise VENDOR_NOT_FOUND
        waiting = (
            select(
                ProductRevision.product_id.label("product_id"),
                ProductRevision.id.label("revision_id"),
                Review.submitted_at.label("submitted_at"),
                Review.id.label("review_id"),
                ProductRevision.version.label("version"),
            )
            .join(Review, Review.product_revision_id == ProductRevision.id)
            .where(
                Review.vendor_id == vendor_id,
                Review.status == ReviewStatus.PENDING,
                Review.subject == ReviewSubject.PRODUCT,
            )
            .subquery()
        )
        # A version in review, else what is live, else the one that was sent back.
        shown = func.coalesce(
            waiting.c.revision_id, Product.live_revision_id, Product.pending_revision_id
        )
        price = (
            select(func.min(ProductRevisionVariant.price_paise))
            .where(
                ProductRevisionVariant.revision_id == ProductRevision.id,
                ProductRevisionVariant.is_active,
            )
            .correlate(ProductRevision)
            .scalar_subquery()
        )
        photo = (
            select(Asset.url)
            .select_from(ProductImage)
            .join(Asset, Asset.id == ProductImage.asset_id)
            .where(ProductImage.revision_id == ProductRevision.id)
            # The front photo when there is one, else the first.
            .order_by(func.coalesce(ProductImage.angle, "") != "front", ProductImage.position)
            .limit(1)
            .correlate(ProductRevision)
            .scalar_subquery()
        )

        def of_photos(value: Any) -> Any:
            return (
                select(value)
                .where(ProductImage.revision_id == ProductRevision.id)
                .correlate(ProductRevision)
                .scalar_subquery()
            )

        named = of_photos(func.count().filter(ProductImage.angle.in_(NAMED_ANGLES)))
        tryon = of_photos(func.count().filter(ProductImage.angle == "tryon"))
        # Of the 4 named and 5 try-on photos; 0 for photos from before slots existed, which
        # cannot be told apart.
        photos_missing = case(
            (of_photos(func.count(ProductImage.angle)) == 0, 0),
            else_=len(NAMED_ANGLES) - named + func.greatest(TRYON_REQUIRED - tryon, 0),
        )
        conditions: tuple[Any, ...] = (
            Product.vendor_id == vendor_id,
            Product.status != ProductStatus.ARCHIVED,
            shown.is_not(None),
            or_(
                waiting.c.revision_id.is_not(None),
                Product.status.in_([ProductStatus.APPROVED, ProductStatus.REJECTED]),
            ),
        )
        joined = and_(waiting.c.product_id == Product.id)
        total = await db.scalar(
            select(func.count()).select_from(Product).outerjoin(waiting, joined).where(*conditions)
        )
        status = case(
            (waiting.c.revision_id.is_not(None), ProductStatus.PENDING_REVIEW.value),
            else_=Product.status,
        )
        rows = await db.execute(
            select(
                Product.id,
                ProductRevision.title,
                status,
                price,
                photo,
                func.coalesce(waiting.c.submitted_at, ProductRevision.submitted_at),
                photos_missing,
                waiting.c.review_id,
                waiting.c.version,
            )
            .outerjoin(waiting, joined)
            .join(ProductRevision, ProductRevision.id == shown)
            .where(*conditions)
            .order_by(
                waiting.c.submitted_at.asc().nulls_last(), Product.created_at.desc(), Product.id
            )
            .limit(limit)
            .offset(offset)
        )
        return VendorProductPage([VendorProduct(*row) for row in rows], total or 0)
