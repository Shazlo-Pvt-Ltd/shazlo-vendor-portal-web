import re
import uuid
from datetime import datetime
from enum import StrEnum
from typing import Annotated, Literal, Self, cast

from fastapi import APIRouter, Depends, Query, Request, Response
from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    ValidationInfo,
    field_validator,
    model_validator,
)
from pydantic_core import PydanticCustomError
from sqlalchemy.ext.asyncio import AsyncSession

from vendor_api.api.common import no_store
from vendor_api.api.deps import CurrentVendorUser, current_vendor_user, limit_product_writes
from vendor_api.core.colours import MAX_OTHER_COLOURS, REPEATED, TOO_MANY, tidy_colour
from vendor_api.core.validation import DatabaseText, MultilineText, VisibleText
from vendor_api.db.models import Gender, ProductStatus
from vendor_api.db.session import get_session
from vendor_api.services.products import (
    MAX_PAGE_SIZE,
    MAX_TRYON_PHOTOS,
    NAMED_ANGLES,
    ImageInput,
    ProductContent,
    ProductService,
    ProductSort,
    ProductSummary,
    ProductView,
    RevisionView,
    VariantInput,
)
from vendor_api.services.store_details import require_payout

router = APIRouter(prefix="/vendor/products", tags=["products"])

Db = Annotated[AsyncSession, Depends(get_session)]
Current = Annotated[CurrentVendorUser, Depends(current_vendor_user)]
WRITE_LIMIT = [Depends(limit_product_writes)]

# Money is integer paise. The cap (about 10 billion rupees) only keeps absurd values out.
MAX_PAISE = 1_000_000_000_000
MAX_VARIANTS = 100
MAX_IMAGES = 13  # 4 named, 4 extra, 5 try-on; the database allows positions 1 to 13
MAX_STOCK = 1_000_000
SKU_PATTERN = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._/ -]*$")


def get_products(request: Request) -> ProductService:
    return cast(ProductService, request.app.state.products)


Products = Annotated[ProductService, Depends(get_products)]


def _blank_to_none(value: object) -> object:
    if isinstance(value, str):
        value = value.strip()
        return value or None
    return value


def _clean_sku(value: str) -> str:
    value = value.strip()
    if not SKU_PATTERN.match(value):
        raise ValueError("use letters, digits, dots, dashes, slashes or spaces, starting with one")
    return value


class PhotoAngle(StrEnum):
    """The slot a photo fills: one each of front, back, detail and worn, up to 4 extras and up
    to 5 try-on photos of real people wearing it."""

    FRONT = "front"
    BACK = "back"
    DETAIL = "detail"
    WORN = "worn"
    EXTRA = "extra"
    TRYON = "tryon"


class VariantBody(BaseModel):
    """A sellable variant. Its `sku` is its identity: the same SKU in a later edit is the same
    variant, so its size and colour cannot change (use a new SKU instead). Without a `sku`, the
    product's variant of that size and colour is meant, or a code is made for a new one. A draft
    may have no price yet."""

    model_config = ConfigDict(extra="forbid")

    sku: str | None = Field(default=None, min_length=1, max_length=64)
    size: VisibleText = Field(default="", max_length=32)
    color: VisibleText = Field(default="", max_length=32)
    # Strict: a JSON integer only. Lax parsing would take `true` as 1 paise and "1499" as 1499.
    price_paise: int | None = Field(default=None, gt=0, le=MAX_PAISE, strict=True)
    mrp_paise: int | None = Field(default=None, gt=0, le=MAX_PAISE, strict=True)
    is_active: bool = True
    stock: int = Field(default=0, ge=0, le=MAX_STOCK, strict=True)

    @field_validator("sku", mode="before")
    @classmethod
    def _trim_sku(cls, value: object) -> object:
        return value.strip() if isinstance(value, str) else value

    @field_validator("sku")
    @classmethod
    def _sku_format(cls, value: str | None) -> str | None:
        return None if value is None else _clean_sku(value)

    @field_validator("size", "color", mode="before")
    @classmethod
    def _trim(cls, value: object) -> object:
        return value.strip() if isinstance(value, str) else value

    @field_validator("mrp_paise")
    @classmethod
    def _mrp(cls, value: int | None, info: ValidationInfo) -> int | None:
        price = info.data.get("price_paise")
        if value is not None and price is not None and value < price:
            raise ValueError("mrp_paise must not be below price_paise")
        return value


class ImageBody(BaseModel):
    model_config = ConfigDict(extra="forbid")

    asset_id: uuid.UUID
    alt_text: VisibleText | None = Field(default=None, max_length=200)
    angle: PhotoAngle = PhotoAngle.EXTRA

    @field_validator("alt_text", mode="before")
    @classmethod
    def _trim_alt(cls, value: object) -> object:
        return _blank_to_none(value)


class ProductContentBody(BaseModel):
    """The whole content of one revision. A `PUT` replaces it, so a field or list left out is
    cleared. Limits are the ones of the published contract (ADR 0003)."""

    model_config = ConfigDict(
        extra="forbid",
        json_schema_extra={
            "examples": [
                {
                    "title": "Block-print cotton kurta",
                    "description": "Hand block printed on soft cotton.",
                    "category": "kurtas",
                    "subcategory": None,
                    "gender": "women",
                    "fabric": "cotton",
                    "weight_grams": 350,
                    "returnable": True,
                    "return_window_days": 7,
                    "main_colour": "Indigo",
                    "other_colours": ["Ivory"],
                    "variants": [
                        {
                            "sku": "KURTA-001-M",
                            "size": "M",
                            "color": "Indigo",
                            "price_paise": 149900,
                            "mrp_paise": 199900,
                            "is_active": True,
                            "stock": 4,
                        }
                    ],
                    "images": [
                        {
                            "asset_id": "3f2b8c1e-5a4d-4e7b-9c3a-1d2e3f4a5b6c",
                            "alt_text": "Front view",
                            "angle": "front",
                        }
                    ],
                }
            ]
        },
    )

    title: VisibleText = Field(min_length=1, max_length=200)
    description: MultilineText | None = Field(default=None, max_length=4000)
    category: VisibleText | None = Field(default=None, min_length=1, max_length=100)
    subcategory: VisibleText | None = Field(default=None, max_length=100)
    gender: Gender | None = None
    fabric: VisibleText | None = Field(default=None, max_length=80)
    # A colour name or a hex code (core/colours.py); the bound here only keeps huge text out.
    main_colour: str | None = Field(default=None, max_length=200)
    other_colours: list[str] = Field(
        default_factory=list, max_length=20, description="Up to 2, as `main_colour`."
    )
    weight_grams: int | None = Field(default=None, gt=0, le=1_000_000)
    returnable: bool = False
    return_window_days: int | None = Field(default=None, ge=0, le=30)
    variants: list[VariantBody] = Field(default_factory=list, max_length=MAX_VARIANTS)
    images: list[ImageBody] = Field(
        default_factory=list,
        max_length=MAX_IMAGES,
        description=(
            "The photos in display order: each one's `position` is its place in this list, "
            "from 1. To reorder them, send the list in the new order."
        ),
    )
    version: int | None = Field(
        default=None,
        ge=1,
        strict=True,
        description=(
            "The product's `version` this edit is based on. When it is not the current one, "
            "nothing is saved (`409 version_conflict`). Not used on create."
        ),
    )

    @field_validator("title", mode="before")
    @classmethod
    def _trim_required(cls, value: object) -> object:
        return value.strip() if isinstance(value, str) else value

    @field_validator("main_colour")
    @classmethod
    def _main_colour(cls, value: str | None) -> str | None:
        return tidy_colour(value) if value and not value.isspace() else None

    @field_validator("other_colours")
    @classmethod
    def _other_colours(cls, values: list[str], info: ValidationInfo) -> list[str]:
        if len(values) > MAX_OTHER_COLOURS:
            raise PydanticCustomError("too_many_colours", TOO_MANY)
        main = info.data.get("main_colour")
        seen = {main.lower()} if main else set()
        tidied: list[str] = []
        for value in values:
            colour = tidy_colour(value)
            if colour.lower() in seen:
                raise PydanticCustomError("repeated_colour", REPEATED)
            seen.add(colour.lower())
            tidied.append(colour)
        return tidied

    @field_validator("images")
    @classmethod
    def _slots(cls, images: list[ImageBody]) -> list[ImageBody]:
        angles = [image.angle for image in images]
        for named in NAMED_ANGLES:
            if angles.count(PhotoAngle(named)) > 1:
                raise PydanticCustomError("photo_slot", f"Only one {named} photo.")
        if angles.count(PhotoAngle.TRYON) > MAX_TRYON_PHOTOS:
            raise PydanticCustomError(
                "photo_slot", f"You can add up to {MAX_TRYON_PHOTOS} try-on photos."
            )
        return images  # the limit on extras depends on the product (services/products.py)

    @field_validator("description", "category", "subcategory", "fabric", mode="before")
    @classmethod
    def _trim_optional(cls, value: object) -> object:
        return _blank_to_none(value)

    @model_validator(mode="after")
    def _consistent(self) -> Self:
        if self.returnable and self.return_window_days is None:
            raise ValueError("return_window_days is required when the product is returnable")
        if not self.returnable:
            self.return_window_days = None  # a window means nothing for a non-returnable product
        skus = [v.sku.lower() for v in self.variants if v.sku is not None]
        if len(set(skus)) != len(skus):
            raise ValueError("variant SKUs must not repeat (letter case is ignored)")
        looks = [(v.size.lower(), v.color.lower()) for v in self.variants]
        if len(set(looks)) != len(looks):
            raise ValueError("two variants cannot have the same size and colour")
        assets = [i.asset_id for i in self.images]
        if len(set(assets)) != len(assets):
            raise ValueError("an image can be used only once per product")
        return self

    def to_content(self) -> ProductContent:
        return ProductContent(
            title=self.title,
            description=self.description,
            category=self.category,
            subcategory=self.subcategory,
            gender=self.gender,
            fabric=self.fabric,
            weight_grams=self.weight_grams,
            returnable=self.returnable,
            return_window_days=self.return_window_days,
            variants=[VariantInput(**v.model_dump()) for v in self.variants],
            images=[ImageInput(**i.model_dump()) for i in self.images],
            main_colour=self.main_colour,
            other_colours=self.other_colours,
        )


class CreateProductBody(ProductContentBody):
    """A new product. The `sku` is its identity and cannot be changed afterwards; the server
    makes one when it is left out."""

    model_config = ConfigDict(
        json_schema_extra={
            "examples": [
                {
                    "sku": "KURTA-001",
                    "title": "Block-print cotton kurta",
                    "description": "Hand block printed on soft cotton.",
                    "category": "kurtas",
                    "subcategory": None,
                    "gender": "women",
                    "fabric": "cotton",
                    "weight_grams": 350,
                    "returnable": True,
                    "return_window_days": 7,
                    "main_colour": "Indigo",
                    "other_colours": ["Ivory"],
                    "variants": [
                        {
                            "sku": "KURTA-001-M",
                            "size": "M",
                            "color": "Indigo",
                            "price_paise": 149900,
                            "mrp_paise": 199900,
                            "is_active": True,
                            "stock": 4,
                        }
                    ],
                    "images": [
                        {
                            "asset_id": "3f2b8c1e-5a4d-4e7b-9c3a-1d2e3f4a5b6c",
                            "alt_text": "Front view",
                            "angle": "front",
                        }
                    ],
                }
            ]
        },
    )

    sku: str | None = Field(default=None, min_length=1, max_length=64)

    @field_validator("sku", mode="before")
    @classmethod
    def _trim_sku(cls, value: object) -> object:
        return value.strip() if isinstance(value, str) else value

    @field_validator("sku")
    @classmethod
    def _sku_format(cls, value: str | None) -> str | None:
        return None if value is None else _clean_sku(value)


class LiveSizeBody(BaseModel):
    model_config = ConfigDict(extra="forbid")

    variant_id: uuid.UUID
    stock: int = Field(ge=0, le=MAX_STOCK, strict=True)


class LiveSizesBody(BaseModel):
    """New values for sizes on sale. Stock only: every other change waits for review."""

    model_config = ConfigDict(
        extra="forbid",
        json_schema_extra={
            "examples": [
                {
                    "expected_version": 3,
                    "sizes": [{"variant_id": "3f2b8c1e-5a4d-4e7b-9c3a-1d2e3f4a5b6c", "stock": 12}],
                }
            ]
        },
    )

    expected_version: int = Field(
        ge=1,
        strict=True,
        description=(
            "The product's `version` the change is based on. When it is not the current one, "
            "nothing is saved (`409 version_conflict`)."
        ),
    )
    sizes: list[LiveSizeBody] = Field(min_length=1, max_length=MAX_VARIANTS)

    @field_validator("sizes")
    @classmethod
    def _once(cls, sizes: list[LiveSizeBody]) -> list[LiveSizeBody]:
        if len({size.variant_id for size in sizes}) != len(sizes):
            raise ValueError("a size can be listed only once")
        return sizes


class VariantOut(BaseModel):
    id: uuid.UUID
    sku: str
    size: str
    color: str
    price_paise: int | None
    mrp_paise: int | None
    is_active: bool
    stock: int


class ImageOut(BaseModel):
    asset_id: uuid.UUID
    url: str
    position: int = Field(
        description="Place in the display order, from 1. `images` is sorted by it."
    )
    alt_text: str | None
    angle: PhotoAngle


class ProductReviewOut(BaseModel):
    status: str
    reason: str | None
    reason_code: str | None
    decided_at: datetime | None


class RevisionOut(BaseModel):
    id: uuid.UUID
    version: int
    # `live`, or for the working revision: editing, in_review, rejected or withdrawn.
    state: str
    title: str
    description: str | None
    category: str | None
    subcategory: str | None
    gender: str | None
    fabric: str | None
    weight_grams: int | None
    returnable: bool
    return_window_days: int | None
    main_colour: str | None
    other_colours: list[str]
    variants: list[VariantOut]
    images: list[ImageOut]
    submitted_at: datetime | None
    review: ProductReviewOut | None
    updated_at: datetime


class ProductOut(BaseModel):
    id: uuid.UUID
    sku: str
    status: str
    version: int = Field(description="Raised by every change to the product.")
    created_at: datetime
    updated_at: datetime
    # What shoppers see: the approved revision. Null until the product is approved.
    live: RevisionOut | None
    # What the vendor is editing or has in review. Never changes `live` until it is approved.
    working: RevisionOut | None


class ProductSummaryOut(BaseModel):
    id: uuid.UUID
    sku: str
    status: str
    version: int
    title: str
    category: str | None
    has_pending_changes: bool
    updated_at: datetime
    # The price and MRP of the first priced size on offer, in paise, and the stock of all sizes
    # on offer. Null on a product without one.
    price_paise: int | None
    mrp_paise: int | None
    stock: int | None
    # The front photo, or else the first one.
    thumbnail_url: str | None
    main_colour: str | None
    gender: str | None
    # `editing`, `in_review`, `rejected` or `withdrawn`; null when there is only the live version.
    working_state: str | None


class ProductPageOut(BaseModel):
    items: list[ProductSummaryOut]
    total: int
    limit: int
    offset: int


def _revision_out(view: RevisionView, state: str | None = None) -> RevisionOut:
    revision = view.revision
    review = view.review
    return RevisionOut(
        id=revision.id,
        version=revision.version,
        state=state or view.state,
        title=revision.title,
        description=revision.description,
        category=revision.category,
        subcategory=revision.subcategory,
        gender=revision.gender,
        fabric=revision.fabric,
        weight_grams=revision.weight_grams,
        returnable=revision.returnable,
        return_window_days=revision.return_window_days,
        main_colour=revision.main_colour,
        other_colours=list(revision.other_colours),
        variants=[VariantOut(**vars_of(v)) for v in view.variants],
        images=[ImageOut.model_validate(vars_of(i)) for i in view.images],
        submitted_at=revision.submitted_at,
        review=(
            ProductReviewOut(
                status=review.status,
                reason=review.reason,
                reason_code=review.reason_code,
                decided_at=review.decided_at,
            )
            if review is not None
            else None
        ),
        updated_at=revision.updated_at,
    )


def vars_of(view: object) -> dict[str, object]:
    return dict(vars(view))


def product_out(view: ProductView) -> ProductOut:
    product = view.product
    return ProductOut(
        id=product.id,
        sku=product.sku,
        status=product.status,
        version=product.version,
        created_at=product.created_at,
        updated_at=product.updated_at,
        live=_revision_out(view.live, "live") if view.live else None,
        working=_revision_out(view.working) if view.working else None,
    )


def summary_out(item: ProductSummary) -> ProductSummaryOut:
    product = item.product
    return ProductSummaryOut(
        id=product.id,
        sku=product.sku,
        status=product.status,
        version=product.version,
        title=item.title,
        category=item.category,
        has_pending_changes=product.pending_revision_id is not None,
        updated_at=product.updated_at,
        price_paise=item.price_paise,
        mrp_paise=item.mrp_paise,
        stock=item.stock,
        thumbnail_url=item.thumbnail_url,
        main_colour=item.main_colour,
        gender=item.gender,
        working_state=item.working_state,
    )


@router.get("")
async def list_products(
    response: Response,
    db: Db,
    products: Products,
    current: Current,
    status: Annotated[
        Literal["draft", "pending_review", "approved", "rejected", "archived"] | None,
        Query(description="Only products in this status. Archived ones show only when asked."),
    ] = None,
    category: Annotated[DatabaseText | None, Query(max_length=100)] = None,
    q: Annotated[
        DatabaseText | None, Query(max_length=100, description="Part of the SKU or title")
    ] = None,
    gender: Literal["women", "men", "unisex"] | None = None,
    in_stock: Annotated[
        bool | None,
        Query(
            description=(
                "true: some stock (total above 0); false: sold out (every size 0). Products "
                "with no sizes match neither."
            )
        ),
    ] = None,
    sort: Annotated[
        ProductSort,
        Query(description="Products without a price come last in both price orders."),
    ] = ProductSort.UPDATED_DESC,
    limit: Annotated[int, Query(ge=1, le=MAX_PAGE_SIZE)] = 25,
    offset: Annotated[int, Query(ge=0, le=100_000)] = 0,
) -> ProductPageOut:
    """The vendor's products, most recently changed first unless `sort` says otherwise."""
    no_store(response)
    page = await products.list_products(
        db,
        current.vendor.id,
        status=ProductStatus(status) if status else None,
        category=category.strip() if category else None,
        search=q.strip() if q else None,
        gender=gender,
        in_stock=in_stock,
        sort=sort,
        limit=limit,
        offset=offset,
    )
    return ProductPageOut(
        items=[summary_out(item) for item in page.items],
        total=page.total,
        limit=page.limit,
        offset=page.offset,
    )


@router.post("", status_code=201, dependencies=WRITE_LIMIT)
async def create_product(
    body: CreateProductBody, response: Response, db: Db, products: Products, current: Current
) -> ProductOut:
    """A new `draft` product. Only a title is needed; a submit needs the rest.
    `409 sku_taken` if the vendor already uses the SKU (case is ignored, archived products keep
    theirs). `409 payout_required` until the owner has saved the payout details."""
    no_store(response)
    await require_payout(db, current.vendor.id)
    view = await products.create(db, current.vendor, current.user.id, body.sku, body.to_content())
    response.headers["Location"] = f"/v1/vendor/products/{view.product.id}"
    return product_out(view)


@router.get("/{product_id}")
async def get_product(
    product_id: uuid.UUID, response: Response, db: Db, products: Products, current: Current
) -> ProductOut:
    no_store(response)
    return product_out(await products.get(db, current.vendor.id, product_id))


@router.put("/{product_id}", dependencies=WRITE_LIMIT)
async def update_product(
    product_id: uuid.UUID,
    body: ProductContentBody,
    response: Response,
    db: Db,
    products: Products,
    current: Current,
) -> ProductOut:
    """Replaces the content of the revision being edited. Editing an approved product leaves
    what is live untouched: it creates a new pending revision (`working`) that goes live only
    when approved. `409 product_in_review` while a version is in review, `409 version_conflict`
    when the `version` sent is not the current one. The SKU cannot change."""
    no_store(response)
    view = await products.update(
        db, current.vendor, current.user.id, product_id, body.to_content(), body.version
    )
    return product_out(view)


@router.patch("/{product_id}/live-sizes", dependencies=WRITE_LIMIT)
async def update_live_sizes(
    product_id: uuid.UUID,
    body: LiveSizesBody,
    response: Response,
    db: Db,
    products: Products,
    current: Current,
) -> ProductOut:
    """Changes the stock of sizes that are on sale, at once and without a review. `404` for a
    product or size that is not yours, `409 not_live` for a product that is not live or a size
    that is not on sale, `409 version_conflict` when `expected_version` is not the current one.
    Raises the product's `version` when a figure changed. The stock is stored; it is not sent to
    the central app yet."""
    no_store(response)
    view = await products.set_live_stock(
        db,
        current.vendor,
        current.user.id,
        product_id,
        {size.variant_id: size.stock for size in body.sizes},
        body.expected_version,
    )
    return product_out(view)


@router.post("/{product_id}/submit", dependencies=WRITE_LIMIT)
async def submit_product(
    product_id: uuid.UUID, response: Response, db: Db, products: Products, current: Current
) -> ProductOut:
    """Sends the revision being edited for review. `422 product_incomplete` lists everything
    missing in `details`, one item each, with `loc: [<requirement>]`: gender, category,
    main_colour, fabric, description, photos, tryon_photos, variants, price_paise,
    store_details. The submitted revision is frozen."""
    no_store(response)
    return product_out(await products.submit(db, current.vendor, current.user.id, product_id))


@router.delete("/{product_id}", status_code=204, dependencies=WRITE_LIMIT)
async def delete_product(
    product_id: uuid.UUID, db: Db, products: Products, current: Current
) -> Response:
    """Deletes a product that was never submitted; archives one that was (it keeps its history
    and SKU, and an approved one goes off sale). `409 product_in_review` while in review."""
    await products.delete(db, current.vendor, product_id)
    response = Response(status_code=204)
    no_store(response)
    return response
