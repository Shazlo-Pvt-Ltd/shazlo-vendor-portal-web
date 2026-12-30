import re
import secrets
import uuid
from collections import Counter
from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from enum import StrEnum
from typing import Any

from sqlalchemy import BigInteger, and_, delete, exists, func, insert, or_, select, true, update
from sqlalchemy.dialects.postgresql import ARRAY, aggregate_order_by
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import aliased

from vendor_api.core.errors import ApiError, FieldProblems
from vendor_api.db.models import (
    ActorType,
    Asset,
    AssetKind,
    AssetStatus,
    Product,
    ProductImage,
    ProductRevision,
    ProductRevisionVariant,
    ProductStatus,
    ProductVariant,
    Review,
    ReviewAction,
    ReviewEvent,
    ReviewStatus,
    ReviewSubject,
    VariantCurrentValue,
    VariantValueChange,
    Vendor,
)
from vendor_api.db.scoped import scoped_select
from vendor_api.services.current_values import newer_stock, stock_counts
from vendor_api.services.outbox import OutboxWriter
from vendor_api.services.store_details import read_store_details

Clock = Callable[[], datetime]

PRODUCT_NOT_FOUND = ApiError.kind(404, "product_not_found", "Product not found")
SKU_TAKEN = ApiError.kind(409, "sku_taken", "You already use this SKU (SKUs ignore letter case)")
PRODUCT_IN_REVIEW = ApiError.kind(
    409,
    "product_in_review",
    "This product has a version in review. Wait for the decision before changing it",
)
PRODUCT_ARCHIVED = ApiError.kind(409, "product_archived", "This product is archived")
NOTHING_TO_SUBMIT = ApiError.kind(
    409, "nothing_to_submit", "There are no unsubmitted changes to send for review"
)
NOT_LIVE = ApiError.kind(
    409,
    "not_live",
    "Only the stock of a size that is on sale changes at once. Other changes wait for review.",
)
VARIANT_NOT_FOUND = ApiError.kind(404, "variant_not_found", "Size not found")
VERSION_CONFLICT = ApiError.kind(
    409,
    "version_conflict",
    "This product changed after you opened it. Nothing was saved; open it again to see the change.",
)

MAX_PAGE_SIZE = 100

# The 4 required product photos, one each; then up to 4 extras and 5 try-on photos.
NAMED_ANGLES = ("front", "back", "detail", "worn")
MAX_EXTRA_PHOTOS = 4
TRYON_REQUIRED = 5
MAX_TRYON_PHOTOS = 5
EXTRA_FULL = f"You can add up to {MAX_EXTRA_PHOTOS} extra photos."
_CODE_UNSAFE = re.compile(r"[^A-Za-z0-9._/ -]+")
_ATTEMPTS = 4
# How the numbers after a taken variant code are looked up: a few at first, then more, in at most
# this many queries of about this many codes. Past them the code gets a random end.
_CODE_LOOKUPS = 5
_CODES_PER_LOOKUP = 2000


@dataclass(frozen=True)
class VariantInput:
    """A variant as the vendor lists it. The SKU is its identity: the same SKU in a later
    revision is the same variant (the central app keeps updating one `variant_id`). Without a
    SKU, the product's variant of that size and colour is meant, or a new code is made."""

    sku: str | None
    size: str
    color: str
    price_paise: int | None
    mrp_paise: int | None
    is_active: bool
    stock: int = 0


@dataclass(frozen=True)
class ImageInput:
    asset_id: uuid.UUID
    alt_text: str | None
    angle: str = "extra"


@dataclass(frozen=True)
class ProductContent:
    """The whole content of one revision. The API has already checked the shape."""

    title: str
    description: str | None
    category: str | None
    subcategory: str | None
    gender: str | None
    fabric: str | None
    weight_grams: int | None
    returnable: bool
    return_window_days: int | None
    variants: list[VariantInput]
    images: list[ImageInput]
    main_colour: str | None = None
    other_colours: list[str] = field(default_factory=list)


@dataclass(frozen=True)
class VariantView:
    id: uuid.UUID
    sku: str
    size: str
    color: str
    price_paise: int | None
    mrp_paise: int | None
    is_active: bool
    stock: int


@dataclass(frozen=True)
class ImageView:
    asset_id: uuid.UUID
    url: str
    position: int
    alt_text: str | None
    # A photo from before slots existed counts as an extra.
    angle: str


def _revision_state(submitted_at: datetime | None, review_status: str | None) -> str:
    if review_status is None:
        return "editing" if submitted_at is None else "in_review"
    return {
        ReviewStatus.PENDING: "in_review",
        ReviewStatus.APPROVED: "approved",
        ReviewStatus.REJECTED: "rejected",
        ReviewStatus.WITHDRAWN: "withdrawn",
    }[ReviewStatus(review_status)]


@dataclass(frozen=True)
class RevisionView:
    revision: ProductRevision
    variants: list[VariantView]
    images: list[ImageView]
    # The latest review of this revision, if it was ever submitted.
    review: Review | None

    @property
    def state(self) -> str:
        """`editing` (not submitted), `in_review`, `rejected` or `withdrawn`; `approved` is the
        live revision."""
        status = self.review.status if self.review else None
        return _revision_state(self.revision.submitted_at, status)


@dataclass(frozen=True)
class ProductView:
    product: Product
    live: RevisionView | None
    # The revision being edited or reviewed (or the last rejected one): never what shoppers see.
    working: RevisionView | None


@dataclass(frozen=True)
class ProductSummary:
    product: Product
    # From the latest revision: the one the vendor last worked on.
    title: str
    category: str | None
    gender: str | None
    main_colour: str | None
    # From its active sizes: the price of the first priced one (in the order the product shows
    # them), and the stock of all. None without one.
    price_paise: int | None
    mrp_paise: int | None
    stock: int | None
    # The front photo, or else the first.
    thumbnail_url: str | None
    # `editing`, `in_review`, `rejected` or `withdrawn`; None when there is only the live version.
    working_state: str | None


class ProductSort(StrEnum):
    UPDATED_DESC = "updated_desc"
    PRICE_ASC = "price_asc"
    PRICE_DESC = "price_desc"
    STOCK_ASC = "stock_asc"


@dataclass(frozen=True)
class ProductPage:
    items: list[ProductSummary]
    total: int
    limit: int
    offset: int


def _like(text: str) -> str:
    escaped = text.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
    return f"%{escaped}%"


def _size_totals() -> Any:
    """Price, MRP and stock over the active sizes of the revision in the row beside it."""
    priced = (ProductRevisionVariant.is_active, ProductRevisionVariant.price_paise.is_not(None))

    def first(column: Any) -> Any:
        in_order = aggregate_order_by(column, ProductVariant.sku_key)
        return func.array_agg(in_order, type_=ARRAY(BigInteger)).filter(*priced)[1]

    return (
        select(
            first(ProductRevisionVariant.price_paise).label("price_paise"),
            first(ProductRevisionVariant.mrp_paise).label("mrp_paise"),
            func.sum(func.coalesce(VariantCurrentValue.stock, ProductRevisionVariant.stock))
            .filter(ProductRevisionVariant.is_active)
            .label("stock"),
        )
        .join(ProductVariant, ProductVariant.id == ProductRevisionVariant.variant_id)
        .outerjoin(
            VariantCurrentValue,
            and_(
                VariantCurrentValue.variant_id == ProductRevisionVariant.variant_id,
                stock_counts(ProductRevision.submitted_at),
            ),
        )
        .where(ProductRevisionVariant.revision_id == ProductRevision.id)
        .correlate(ProductRevision)
        .lateral("size_totals")
    )


class ProductService:
    """A vendor's catalog: create, list, read, edit, submit, delete or archive products.

    **Content lives in revisions.** A product's `live_revision_id` is what shoppers see and its
    `pending_revision_id` is the revision being edited or reviewed. An edit never touches the
    live revision: editing an approved product adds a new revision (the next version number) and
    points `pending_revision_id` at it, while the status stays `approved`. A revision that was
    submitted is frozen by the database, so while one is in review the product cannot be edited
    (`409 product_in_review`): there is room for one pending revision, and a decision comes soon.

    **Variants** keep their identity (SKU, size, colour) across revisions; each revision says
    which variants it offers and at what price. **SKUs** are unique per vendor ignoring case, for
    products and for variants, and stay reserved when a product is archived.

    Every write first locks the product row, so two requests on one product run one after the
    other. Every query goes through the caller's vendor id: another vendor's product is a 404.
    Commits its own changes.
    """

    def __init__(
        self, clock: Clock = lambda: datetime.now(UTC), events: OutboxWriter | None = None
    ) -> None:
        self._clock = clock
        self._events = events  # tells the central app when a live product is archived

    # --- Reading ---------------------------------------------------------------------------

    async def list_products(
        self,
        db: AsyncSession,
        vendor_id: uuid.UUID,
        *,
        status: ProductStatus | None,
        category: str | None,
        search: str | None,
        gender: str | None = None,
        in_stock: bool | None = None,
        sort: ProductSort = ProductSort.UPDATED_DESC,
        limit: int,
        offset: int,
    ) -> ProductPage:
        """The vendor's products, most recently changed first unless `sort` says otherwise.
        Archived ones are left out unless `status=archived` asks for them. Everything a row shows
        comes from the latest revision, in the same few queries whatever the page holds."""
        newest = aliased(ProductRevision)
        latest = (
            select(newest.id)
            .where(newest.product_id == Product.id)
            .order_by(newest.version.desc())
            .limit(1)
            .correlate(Product)
            .scalar_subquery()
        )
        sizes = _size_totals()
        conditions: list[Any] = []
        if gender:
            conditions.append(ProductRevision.gender == gender)
        if in_stock is not None:
            # A product with no sizes has no stock figure: it is neither.
            conditions.append(sizes.c.stock > 0 if in_stock else sizes.c.stock == 0)
        if status is not None:
            conditions.append(Product.status == status)
        else:
            conditions.append(Product.status != ProductStatus.ARCHIVED)
        if category:
            conditions.append(func.lower(ProductRevision.category) == category.lower())
        if search:
            pattern = _like(search.lower())
            conditions.append(
                or_(
                    Product.sku_key.like(pattern, escape="\\"),
                    func.lower(ProductRevision.title).like(pattern, escape="\\"),
                )
            )
        base = (
            scoped_select(Product, vendor_id)
            .add_columns(ProductRevision, sizes.c.price_paise, sizes.c.mrp_paise, sizes.c.stock)
            .join_from(Product, ProductRevision, ProductRevision.id == latest)
            .outerjoin(sizes, true())
            .where(*conditions)
        )
        first_by: dict[ProductSort, list[Any]] = {
            ProductSort.UPDATED_DESC: [],
            ProductSort.PRICE_ASC: [sizes.c.price_paise.asc().nulls_last()],
            ProductSort.PRICE_DESC: [sizes.c.price_paise.desc().nulls_last()],
            ProductSort.STOCK_ASC: [func.coalesce(sizes.c.stock, 0).asc()],
        }
        total = await db.scalar(select(func.count()).select_from(base.order_by(None).subquery()))
        result = await db.execute(
            # Equal rows keep one order (the id is unique), so pages neither repeat nor skip.
            base.order_by(*first_by[sort], Product.updated_at.desc(), Product.id)
            .limit(limit)
            .offset(offset)
            .execution_options(populate_existing=True)
        )
        rows = result.all()
        revision_ids = [row.ProductRevision.id for row in rows]
        thumbnails = await self._thumbnails(db, vendor_id, revision_ids)
        reviews = await self._review_statuses(db, vendor_id, revision_ids)
        items = []
        for row in rows:
            product, revision = row.Product, row.ProductRevision
            state = None
            if revision.id != product.live_revision_id:
                state = _revision_state(revision.submitted_at, reviews.get(revision.id))
            items.append(
                ProductSummary(
                    product=product,
                    title=revision.title,
                    category=revision.category,
                    gender=revision.gender,
                    main_colour=revision.main_colour,
                    price_paise=row.price_paise,
                    mrp_paise=row.mrp_paise,
                    stock=row.stock,
                    thumbnail_url=thumbnails.get(revision.id),
                    # An archived product's last version stays approved: nothing is being worked on.
                    working_state=None if state == "approved" else state,
                )
            )
        return ProductPage(items, total or 0, limit, offset)

    async def _thumbnails(
        self, db: AsyncSession, vendor_id: uuid.UUID, revision_ids: list[uuid.UUID]
    ) -> dict[uuid.UUID, str]:
        result = await db.execute(
            select(ProductImage.revision_id, Asset.url)
            .join(Asset, Asset.id == ProductImage.asset_id)
            .where(ProductImage.vendor_id == vendor_id, ProductImage.revision_id.in_(revision_ids))
            .distinct(ProductImage.revision_id)
            .order_by(
                ProductImage.revision_id,
                func.coalesce(ProductImage.angle == "front", False).desc(),
                ProductImage.position,
            )
        )
        return {row.revision_id: row.url for row in result}

    async def _review_statuses(
        self, db: AsyncSession, vendor_id: uuid.UUID, revision_ids: list[uuid.UUID]
    ) -> dict[uuid.UUID | None, str]:
        """The status of each revision's latest review."""
        result = await db.execute(
            scoped_select(Review, vendor_id)
            .with_only_columns(Review.product_revision_id, Review.status)
            .where(Review.product_revision_id.in_(revision_ids))
            .distinct(Review.product_revision_id)
            .order_by(Review.product_revision_id, Review.created_at.desc())
        )
        return {row.product_revision_id: row.status for row in result}

    async def get(
        self, db: AsyncSession, vendor_id: uuid.UUID, product_id: uuid.UUID
    ) -> ProductView:
        product = await self._product(db, vendor_id, product_id)
        return await self._view(db, product)

    # --- Writing ---------------------------------------------------------------------------

    async def create(
        self,
        db: AsyncSession,
        vendor: Vendor,
        user_id: uuid.UUID,
        sku: str | None,
        content: ProductContent,
    ) -> ProductView:
        """A new `draft` product with revision 1 as its pending (editable) revision."""
        vendor_id = vendor.id  # read before a rollback expires the object

        async def attempt() -> Product:
            product = await self._stage(db, vendor_id, user_id, sku, content)
            await db.commit()
            return product

        generated = sku is None or any(v.sku is None for v in content.variants)
        product = await self._retrying(db, attempt, generated)
        return await self._view(db, product)

    async def stage_create(
        self,
        db: AsyncSession,
        vendor: Vendor,
        user_id: uuid.UUID,
        sku: str | None,
        content: ProductContent,
    ) -> Product:
        """`create` without the commit or the rollback, for a caller that creates many products in
        one transaction (the bulk import) and decides what to do with a failure. A uniqueness
        clash raises `IntegrityError`; `conflict_of` turns it into the API's answer."""
        return await self._stage(db, vendor.id, user_id, sku, content)

    async def _stage(
        self,
        db: AsyncSession,
        vendor_id: uuid.UUID,
        user_id: uuid.UUID,
        sku: str | None,
        content: ProductContent,
    ) -> Product:
        await self._check_assets(db, vendor_id, content)
        _check_extras(content, MAX_EXTRA_PHOTOS)
        # A made code that is already used fails the unique constraint, and `create` tries another.
        product = Product(vendor_id=vendor_id, sku=sku or f"P-{secrets.token_hex(4).upper()}")
        db.add(product)
        await db.flush()
        revision = await self._new_revision(db, product, user_id, 1, content)
        product.pending_revision_id = revision.id
        await self._write_children(db, product, revision, content)
        await db.flush()
        return product

    async def update(
        self,
        db: AsyncSession,
        vendor: Vendor,
        user_id: uuid.UUID,
        product_id: uuid.UUID,
        content: ProductContent,
        expected_version: int | None = None,
    ) -> ProductView:
        """Replaces the content of the editable revision. If there is none (an approved product
        with nothing pending, or a rejected one) a new revision is made, so what is live does not
        change. With `expected_version`, a product that changed since is left as it is."""
        vendor_id = vendor.id

        async def attempt() -> Product:
            product = await self._product(db, vendor_id, product_id, lock=True)
            if product.status == ProductStatus.ARCHIVED:
                raise PRODUCT_ARCHIVED
            revision = await self._editable_revision(db, product)
            if expected_version is not None and expected_version != product.version:
                raise VERSION_CONFLICT
            await self._check_assets(db, vendor_id, content)
            _check_extras(content, await self._extra_allowance(db, product))
            if revision is None:
                version = await db.scalar(
                    select(func.max(ProductRevision.version)).where(
                        ProductRevision.product_id == product.id
                    )
                )
                revision = await self._new_revision(
                    db, product, user_id, (version or 0) + 1, content
                )
                product.pending_revision_id = revision.id
                if product.live_revision_id is None:
                    product.status = ProductStatus.DRAFT  # a rejected product is being reworked
            else:
                _apply(revision, content)
                await db.execute(
                    delete(ProductRevisionVariant).where(
                        ProductRevisionVariant.revision_id == revision.id
                    )
                )
                await db.execute(
                    delete(ProductImage).where(ProductImage.revision_id == revision.id)
                )
                await db.flush()
            await self._write_children(db, product, revision, content)
            product.version += 1
            await db.flush()
            await self._drop_unused_variants(db, product)
            await db.commit()
            return product

        generated = any(v.sku is None for v in content.variants)
        product = await self._retrying(db, attempt, generated)
        return await self._view(db, product)

    async def _retrying(
        self, db: AsyncSession, attempt: Callable[[], Awaitable[Product]], generated: bool
    ) -> Product:
        """Runs one write transaction, again if a code the server made was taken meanwhile."""
        for tried in range(1, _ATTEMPTS + 1):
            try:
                return await attempt()
            except IntegrityError as error:
                await db.rollback()
                if generated and tried < _ATTEMPTS and "sku_key" in str(error.orig):
                    continue
                raise _conflict(error) from error
            except BaseException:
                await db.rollback()
                raise
        raise AssertionError("unreachable")

    async def _extra_allowance(self, db: AsyncSession, product: Product) -> int:
        """4, or more for a product that already has more photos without a named slot (saved
        before slots existed): they can stay, and no new one joins them."""
        latest = (
            select(ProductRevision.id)
            .where(ProductRevision.product_id == product.id)
            .order_by(ProductRevision.version.desc())
            .limit(1)
            .scalar_subquery()
        )
        kept = await db.scalar(
            select(func.count())
            .select_from(ProductImage)
            .where(
                ProductImage.revision_id == latest,
                or_(ProductImage.angle.is_(None), ProductImage.angle == "extra"),
            )
        )
        return max(MAX_EXTRA_PHOTOS, kept or 0)

    async def submit(
        self, db: AsyncSession, vendor: Vendor, user_id: uuid.UUID, product_id: uuid.UUID
    ) -> ProductView:
        """Sends the editable revision for review: it is stamped `submitted_at` (and frozen), a
        pending review and its `submitted` audit event are written, all in one transaction. A
        product that was never approved becomes `pending_review`."""
        try:
            product = await self._product(db, vendor.id, product_id, lock=True)
            if product.status == ProductStatus.ARCHIVED:
                raise PRODUCT_ARCHIVED
            revision = await self._editable_revision(db, product)
            if revision is None:
                raise NOTHING_TO_SUBMIT
            await self._check_complete(db, vendor, revision)
            product.version += 1
            now = self._clock()
            revision.submitted_at = now
            if product.live_revision_id is None:
                product.status = ProductStatus.PENDING_REVIEW
            review = Review(
                vendor_id=vendor.id,
                subject=ReviewSubject.PRODUCT,
                product_revision_id=revision.id,
                submitted_by=user_id,
                submitted_at=now,
            )
            db.add(review)
            await db.flush()
            db.add(
                ReviewEvent(
                    review_id=review.id,
                    action=ReviewAction.SUBMITTED,
                    actor_type=ActorType.VENDOR,
                    actor_id=user_id,
                )
            )
            await db.flush()
            await db.commit()
        except BaseException:
            await db.rollback()
            raise
        return await self._view(db, product)

    async def set_live_stock(
        self,
        db: AsyncSession,
        vendor: Vendor,
        user_id: uuid.UUID,
        product_id: uuid.UUID,
        stocks: dict[uuid.UUID, int],
        expected_version: int,
    ) -> ProductView:
        """Changes the stock of sizes on sale, without a review. The approved revision stays as
        it is: the new figure goes beside it, with a history row, and `version` is raised. An
        unsubmitted edit gets the figure too, so approving that edit later does not undo it."""
        try:
            product = await self._product(db, vendor.id, product_id, lock=True)
            if product.status == ProductStatus.ARCHIVED:
                raise PRODUCT_ARCHIVED
            found = await db.scalar(
                select(func.count())
                .select_from(ProductVariant)
                .where(ProductVariant.product_id == product.id, ProductVariant.id.in_(stocks))
            )
            if found != len(stocks):
                raise VARIANT_NOT_FOUND
            if expected_version != product.version:
                raise VERSION_CONFLICT
            live = await self._revision(db, product.live_revision_id)
            if product.status != ProductStatus.APPROVED or live is None:
                raise NOT_LIVE
            offered = {
                row.variant_id: row.stock
                for row in await db.execute(
                    select(ProductRevisionVariant.variant_id, ProductRevisionVariant.stock).where(
                        ProductRevisionVariant.revision_id == live.id,
                        ProductRevisionVariant.variant_id.in_(stocks),
                        ProductRevisionVariant.is_active.is_(True),
                    )
                )
            }
            if len(offered) != len(stocks):
                raise NOT_LIVE
            offered.update({k: v for k, v in (await newer_stock(db, live)).items() if k in offered})
            changed = {k: v for k, v in stocks.items() if offered[k] != v}
            if changed:
                pending = await self._revision(db, product.pending_revision_id)
                # After every submission so far, also when another server's clock is ahead.
                now = self._clock()
                for revision in (live, pending):
                    if revision is not None and revision.submitted_at is not None:
                        now = max(now, revision.submitted_at + timedelta(microseconds=1))
                await self._write_stock(db, product, user_id, offered, changed, now)
                if pending is not None and pending.submitted_at is None:
                    for variant_id, stock in changed.items():
                        await db.execute(
                            update(ProductRevisionVariant)
                            .where(
                                ProductRevisionVariant.revision_id == pending.id,
                                ProductRevisionVariant.variant_id == variant_id,
                            )
                            .values(stock=stock)
                        )
                product.version += 1
            await db.commit()
        except BaseException:
            await db.rollback()
            raise
        return await self._view(db, product)

    async def _write_stock(
        self,
        db: AsyncSession,
        product: Product,
        user_id: uuid.UUID,
        before: dict[uuid.UUID, int],
        changed: dict[uuid.UUID, int],
        now: datetime,
    ) -> None:
        rows = {
            row.variant_id: row
            for row in await db.scalars(
                scoped_select(VariantCurrentValue, product.vendor_id)
                .where(VariantCurrentValue.variant_id.in_(changed))
                .execution_options(populate_existing=True)
            )
        }
        for variant_id, stock in changed.items():
            row = rows.get(variant_id)
            if row is None:
                row = VariantCurrentValue(
                    variant_id=variant_id, product_id=product.id, vendor_id=product.vendor_id
                )
                db.add(row)
            row.stock, row.stock_changed_at, row.stock_changed_by = stock, now, user_id
        await db.flush()  # first: the database checks each history row against the current one
        for variant_id, stock in changed.items():
            db.add(
                VariantValueChange(
                    variant_id=variant_id,
                    product_id=product.id,
                    vendor_id=product.vendor_id,
                    field="stock",
                    old_value=before[variant_id],
                    new_value=stock,
                    changed_by=user_id,
                    changed_at=now,
                )
            )
        await db.flush()

    async def delete(self, db: AsyncSession, vendor: Vendor, product_id: uuid.UUID) -> None:
        """Removes a product that was never submitted. Anything that was ever submitted is
        **archived** instead (kept as history, its SKU stays reserved); archiving an approved
        product takes it off sale and raises its `version`. A product in review cannot be
        removed. Deleting an archived product again does nothing."""
        try:
            product = await self._product(db, vendor.id, product_id, lock=True)
            if product.status == ProductStatus.ARCHIVED:
                return
            if await self._in_review(db, product):
                raise PRODUCT_IN_REVIEW
            ever_submitted = await db.scalar(
                select(
                    exists().where(
                        ProductRevision.product_id == product.id,
                        ProductRevision.submitted_at.is_not(None),
                    )
                )
            )
            # The two revision pointers and the revisions point at each other: clear them first.
            was_live = product.live_revision_id is not None
            product.pending_revision_id = None
            if not ever_submitted:
                product.live_revision_id = None
            await db.flush()
            # Revisions that were never submitted can go (their variants and images cascade).
            await db.execute(
                delete(ProductRevision).where(
                    ProductRevision.product_id == product.id,
                    ProductRevision.submitted_at.is_(None),
                )
            )
            if not ever_submitted:
                await db.execute(
                    delete(ProductVariant).where(ProductVariant.product_id == product.id)
                )
                await db.execute(delete(Product).where(Product.id == product.id))
            else:
                await self._drop_unused_variants(db, product)
                product.status = ProductStatus.ARCHIVED
                product.version += 1
                if was_live and self._events is not None:
                    await self._events.product_archived(db, product, self._clock())
            await db.flush()
            await db.commit()
        except BaseException:
            await db.rollback()
            raise

    # --- Helpers ---------------------------------------------------------------------------

    async def _product(
        self, db: AsyncSession, vendor_id: uuid.UUID, product_id: uuid.UUID, lock: bool = False
    ) -> Product:
        query = (
            scoped_select(Product, vendor_id)
            .where(Product.id == product_id)
            .execution_options(populate_existing=True)
        )
        if lock:
            query = query.with_for_update()
        product: Product | None = await db.scalar(query)
        if product is None:
            raise PRODUCT_NOT_FOUND  # another vendor's id looks the same as one that is not there
        return product

    async def _revision(
        self, db: AsyncSession, revision_id: uuid.UUID | None
    ) -> ProductRevision | None:
        if revision_id is None:
            return None
        return await db.scalar(
            select(ProductRevision)
            .where(ProductRevision.id == revision_id)
            .execution_options(populate_existing=True)
        )

    async def _in_review(self, db: AsyncSession, product: Product) -> bool:
        if product.pending_revision_id is None:
            return False
        return bool(
            await db.scalar(
                select(
                    exists().where(
                        Review.product_revision_id == product.pending_revision_id,
                        Review.status == ReviewStatus.PENDING,
                    )
                )
            )
        )

    async def _editable_revision(
        self, db: AsyncSession, product: Product
    ) -> ProductRevision | None:
        """The pending revision if it is still being edited; None if there is none or the last
        one was already decided. Raises while one is in review."""
        pending = await self._revision(db, product.pending_revision_id)
        if pending is None:
            return None
        if pending.submitted_at is None:
            return pending
        if await self._in_review(db, product):
            raise PRODUCT_IN_REVIEW
        return None

    async def _new_revision(
        self,
        db: AsyncSession,
        product: Product,
        user_id: uuid.UUID,
        version: int,
        content: ProductContent,
    ) -> ProductRevision:
        revision = ProductRevision(
            product_id=product.id,
            vendor_id=product.vendor_id,
            version=version,
            created_by=user_id,
        )
        _apply(revision, content)
        db.add(revision)
        await db.flush()
        return revision

    async def _write_children(
        self, db: AsyncSession, product: Product, revision: ProductRevision, content: ProductContent
    ) -> None:
        """Adds the revision's variants (new identities as needed) and ordered images."""
        identities = list(
            await db.scalars(
                select(ProductVariant)
                .where(ProductVariant.product_id == product.id)
                .order_by(ProductVariant.created_at, ProductVariant.sku_key)
                .execution_options(populate_existing=True)
            )
        )
        existing = {v.sku_key: v for v in identities}
        looks: dict[tuple[str, str], ProductVariant] = {}
        for variant in identities:
            looks.setdefault((variant.size.lower(), variant.color.lower()), variant)
        keys = [v.sku.lower() for v in content.variants if v.sku is not None]
        if keys:
            taken = await db.scalar(
                select(func.count())
                .select_from(ProductVariant)
                .where(
                    ProductVariant.vendor_id == product.vendor_id,
                    ProductVariant.sku_key.in_(keys),
                    ProductVariant.product_id != product.id,
                )
            )
            if taken:
                raise SKU_TAKEN
        used = {*existing, *keys}
        made = await self._free_codes(
            db,
            product,
            [
                item.size
                for item in content.variants
                if item.sku is None and (item.size.lower(), item.color.lower()) not in looks
            ],
            used,
        )
        chosen: list[tuple[VariantInput, uuid.UUID]] = []
        new: list[dict[str, object]] = []
        for item in content.variants:
            if item.sku is None:
                found = looks.get((item.size.lower(), item.color.lower()))
            else:
                found = existing.get(item.sku.lower())
                if found is not None and (found.size, found.color) != (item.size, item.color):
                    raise ApiError(
                        422,
                        "variant_identity_changed",
                        f"Variant {found.sku} is {found.size or '-'}/{found.color or '-'}; "
                        "a size or colour cannot change. Use a new SKU for a different variant",
                    )
            if found is not None:
                chosen.append((item, found.id))
                continue
            sku = item.sku or made[item.size].pop(0)
            variant_id = uuid.uuid4()  # ours, so the new variants can go in one statement
            new.append(
                {
                    "id": variant_id,
                    "product_id": product.id,
                    "vendor_id": product.vendor_id,
                    "sku": sku,
                    "size": item.size,
                    "color": item.color,
                }
            )
            chosen.append((item, variant_id))
        if new:
            await db.execute(insert(ProductVariant), new)
        for item, variant_id in chosen:
            db.add(
                ProductRevisionVariant(
                    revision_id=revision.id,
                    variant_id=variant_id,
                    product_id=product.id,
                    price_paise=item.price_paise,
                    mrp_paise=item.mrp_paise,
                    is_active=item.is_active,
                    stock=item.stock,
                )
            )
        for position, image in enumerate(content.images, start=1):
            db.add(
                ProductImage(
                    revision_id=revision.id,
                    vendor_id=product.vendor_id,
                    asset_id=image.asset_id,
                    position=position,
                    alt_text=image.alt_text,
                    angle=image.angle,
                )
            )

    async def _drop_unused_variants(self, db: AsyncSession, product: Product) -> None:
        """Removes the variants no revision of the product lists any more (a draft dropped them
        before it was ever submitted), so saving a draft again and again leaves nothing behind.
        The product's row is locked and its revision rows are flushed."""
        await db.execute(
            delete(ProductVariant)
            .where(
                ProductVariant.product_id == product.id,
                ~exists().where(ProductRevisionVariant.variant_id == ProductVariant.id),
            )
            .execution_options(synchronize_session=False)
        )

    async def _free_codes(
        self, db: AsyncSession, product: Product, sizes: list[str], used: set[str]
    ) -> dict[str, list[str]]:
        """A code for each of `sizes` (a size is there once for each colour), by size and in order:
        `<product code>-<size>` (`-OS` for One size), numbered if that is already used. `used`
        holds the codes known to be taken; what the vendor uses elsewhere is looked up for all the
        sizes together, so the number of queries does not grow with it."""
        made: dict[str, list[str]] = {size: [] for size in sizes}
        missing = Counter(sizes)
        taken = set(used)
        first, count = 1, 1  # the plain code alone: it is nearly always free
        for lookup in range(_CODE_LOOKUPS + 1):
            if not missing:
                return made
            codes = {
                size: [_variant_code(product.sku, size, n) for n in range(first, first + count)]
                for size in missing
            }
            with db.no_autoflush:
                taken.update(
                    await db.scalars(
                        select(ProductVariant.sku_key).where(
                            ProductVariant.vendor_id == product.vendor_id,
                            ProductVariant.sku_key.in_(
                                {code.lower() for group in codes.values() for code in group}
                            ),
                        )
                    )
                )
            for size, group in codes.items():
                for code in group:
                    if missing[size] and code.lower() not in taken:
                        made[size].append(code)
                        taken.add(code.lower())
                        missing[size] -= 1
            missing = +missing  # only the sizes that still need some
            first += count
            count = min(10 * 4**lookup, _CODES_PER_LOOKUP // max(1, len(missing)))
        for size, left in missing.items():
            made[size] += [
                _variant_code(product.sku, size, secrets.token_hex(4).upper()) for _ in range(left)
            ]
        return made

    async def _check_assets(
        self, db: AsyncSession, vendor_id: uuid.UUID, content: ProductContent
    ) -> None:
        """Every image must be this vendor's ready `product_image` asset. Another vendor's file
        gets the same answer as one that does not exist."""
        wanted = {image.asset_id for image in content.images}
        if not wanted:
            return
        found = set(
            await db.scalars(
                scoped_select(Asset, vendor_id)
                .with_only_columns(Asset.id)
                .where(
                    Asset.id.in_(wanted),
                    Asset.kind == AssetKind.PRODUCT_IMAGE,
                    Asset.status == AssetStatus.READY,
                )
            )
        )
        if found != wanted:
            raise ApiError(
                422, "invalid_asset", "Every image must be one of your uploaded product images"
            )

    async def _check_complete(
        self, db: AsyncSession, vendor: Vendor, revision: ProductRevision
    ) -> None:
        """Every requirement of a submit (`SubmitRequirement`), all the missing ones at once."""
        prices = (
            await db.scalars(
                select(ProductRevisionVariant.price_paise).where(
                    ProductRevisionVariant.revision_id == revision.id,
                    ProductRevisionVariant.is_active.is_(True),
                )
            )
        ).all()
        images = (
            await db.execute(
                select(ProductImage.asset_id, ProductImage.angle).where(
                    ProductImage.revision_id == revision.id
                )
            )
        ).all()
        store = await read_store_details(db, vendor)
        missing = missing_requirements(
            revision, prices, [angle for _, angle in images], store.complete
        )
        if missing:
            raise ApiError(
                422,
                "product_incomplete",
                "Finish the product before sending it for review",
                details=[
                    {"loc": [key], "msg": message, "type": "missing"}
                    for key, message in missing.items()
                ],
            )
        assets = [asset_id for asset_id, _ in images]
        usable = await db.scalar(
            select(func.count())
            .select_from(Asset)
            .where(
                Asset.vendor_id == vendor.id,
                Asset.id.in_(assets),
                Asset.status == AssetStatus.READY,
            )
        )
        if usable != len(assets):  # an image was deleted since it was added
            raise ApiError(
                422, "invalid_asset", "Every image must be one of your uploaded product images"
            )

    async def _view(self, db: AsyncSession, product: Product) -> ProductView:
        live = await self._revision(db, product.live_revision_id)
        working = await self._revision(db, product.pending_revision_id)
        if working is None:
            # Nothing pending: show the last version if it is not the live one (a rejected one).
            latest = await db.scalar(
                select(ProductRevision)
                .where(ProductRevision.product_id == product.id)
                .order_by(ProductRevision.version.desc())
                .limit(1)
                .execution_options(populate_existing=True)
            )
            if latest is not None and latest.id != product.live_revision_id:
                working = latest
        return ProductView(
            product,
            await self._revision_view(db, live) if live else None,
            await self._revision_view(db, working) if working else None,
        )

    async def _revision_view(self, db: AsyncSession, revision: ProductRevision) -> RevisionView:
        variant_rows = await db.execute(
            select(ProductVariant, ProductRevisionVariant)
            .join(ProductRevisionVariant, ProductRevisionVariant.variant_id == ProductVariant.id)
            .where(ProductRevisionVariant.revision_id == revision.id)
            .order_by(ProductVariant.sku_key)
            .execution_options(populate_existing=True)
        )
        current = await newer_stock(db, revision)
        variants = [
            VariantView(
                v.id,
                v.sku,
                v.size,
                v.color,
                rv.price_paise,
                rv.mrp_paise,
                rv.is_active,
                current.get(v.id, rv.stock),
            )
            for v, rv in variant_rows
        ]
        image_rows = await db.execute(
            select(ProductImage, Asset.url)
            .join(Asset, Asset.id == ProductImage.asset_id)
            .where(ProductImage.revision_id == revision.id)
            .order_by(ProductImage.position)
        )
        images = [
            ImageView(image.asset_id, url, image.position, image.alt_text, image.angle or "extra")
            for image, url in image_rows
        ]
        review = await db.scalar(
            select(Review)
            .where(Review.product_revision_id == revision.id)
            .order_by(Review.created_at.desc())
            .limit(1)
            .execution_options(populate_existing=True)
        )
        return RevisionView(revision, variants, images, review)


def _variant_code(product_code: str, size: str, number: int | str) -> str:
    part = "OS" if size == "One size" else _CODE_UNSAFE.sub("-", size).strip()
    suffix = (f"-{part}" if part else "") + (f"-{number}" if number != 1 else "")
    return f"{product_code[: 64 - len(suffix)].rstrip()}{suffix}"


def missing_requirements(
    revision: ProductRevision,
    prices: Sequence[int | None],
    angles: Sequence[str | None],
    store_complete: bool,
) -> dict[str, str]:
    """What keeps a revision from review, keyed and ordered as the 422 lists it, in the words of
    the portal's copy. `prices` are those of the active sizes, `angles` the photos' slots."""
    missing: dict[str, str] = {}
    if not revision.gender:
        missing["gender"] = "Choose who it is for: women, men or unisex."
    if not revision.category:
        missing["category"] = "Choose a product type."
    if not revision.main_colour:
        missing["main_colour"] = "Choose the main colour."
    if not revision.fabric:
        missing["fabric"] = "Add the material, like 100% linen."
    if not revision.description:
        missing["description"] = "Add a description."
    named = [angle for angle in NAMED_ANGLES if angle not in angles]
    if named:
        words = named[0] if len(named) == 1 else f"{', '.join(named[:-1])} and {named[-1]}"
        missing["photos"] = f"Add the {words} photo{'' if len(named) == 1 else 's'}."
    more = TRYON_REQUIRED - angles.count("tryon")
    if more > 0:
        missing["tryon_photos"] = (
            f"Add {more} more try-on photo{'' if more == 1 else 's'}. "
            "We need 5 photos of real people wearing it."
        )
    if not prices:
        missing["variants"] = "Add at least one size."
    if not prices or None in prices:
        missing["price_paise"] = "Add a selling price."
    if not store_complete:
        missing["store_details"] = "Finish your store details first."
    return missing


def _check_extras(content: ProductContent, allowed: int) -> None:
    if sum(1 for image in content.images if image.angle == "extra") > allowed:
        raise FieldProblems({"images": EXTRA_FULL})


def _apply(revision: ProductRevision, content: ProductContent) -> None:
    revision.title = content.title
    revision.description = content.description
    revision.category = content.category
    revision.subcategory = content.subcategory
    revision.gender = content.gender
    revision.fabric = content.fabric
    revision.weight_grams = content.weight_grams
    revision.returnable = content.returnable
    revision.return_window_days = content.return_window_days
    revision.main_colour = content.main_colour
    revision.other_colours = list(content.other_colours)


def conflict_of(error: IntegrityError) -> ApiError:
    """The API's answer for a uniqueness error raised by `stage_create` (or re-raises it)."""
    return _conflict(error)


def _conflict(error: IntegrityError) -> ApiError:
    """Maps the database's uniqueness errors (a race the pre-checks could not see) to answers."""
    message = str(error.orig)
    if "product_variants_product_id_size_color" in message:
        return ApiError(
            409, "variant_conflict", "Two variants of this product have the same size and colour"
        )
    if "sku_key" in message:
        return SKU_TAKEN()
    raise error
