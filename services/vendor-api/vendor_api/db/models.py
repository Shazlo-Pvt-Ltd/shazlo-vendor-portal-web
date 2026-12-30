import uuid
from datetime import datetime
from enum import StrEnum
from typing import Any

from sqlalchemy import (
    BigInteger,
    Boolean,
    CheckConstraint,
    Computed,
    DateTime,
    ForeignKey,
    ForeignKeyConstraint,
    Identity,
    Index,
    Integer,
    LargeBinary,
    String,
    Text,
    UniqueConstraint,
    func,
    text,
)
from sqlalchemy.dialects.postgresql import ARRAY, JSONB, UUID
from sqlalchemy.orm import Mapped, mapped_column, validates

from vendor_api.db.base import Base


class VendorStatus(StrEnum):
    PENDING = "pending"
    APPROVED = "approved"
    REJECTED = "rejected"
    SUSPENDED = "suspended"


class VendorUserRole(StrEnum):
    OWNER = "owner"
    STAFF = "staff"


class VendorUserStatus(StrEnum):
    INVITED = "invited"
    ACTIVE = "active"
    DISABLED = "disabled"


class ActorType(StrEnum):
    ADMIN = "admin"
    SYSTEM = "system"
    VENDOR = "vendor"


class TokenPurpose(StrEnum):
    VERIFY_EMAIL = "verify_email"
    INVITE = "invite"
    RESET_PASSWORD = "reset_password"  # noqa: S105  (a purpose name, not a password)


class AssetKind(StrEnum):
    BRAND_LOGO = "brand_logo"
    BRAND_BANNER = "brand_banner"
    PRODUCT_IMAGE = "product_image"
    SIZE_CHART = "size_chart"  # a photo of a brand's own size chart (#265)


class AssetProvider(StrEnum):
    CLOUDINARY = "cloudinary"


class AssetStatus(StrEnum):
    PENDING = "pending"
    READY = "ready"
    DELETED = "deleted"


class BrandProfileState(StrEnum):
    DRAFT = "draft"
    PENDING_REVIEW = "pending_review"
    PUBLISHED = "published"
    SUPERSEDED = "superseded"
    REJECTED = "rejected"


class ProductStatus(StrEnum):
    DRAFT = "draft"
    PENDING_REVIEW = "pending_review"
    APPROVED = "approved"
    REJECTED = "rejected"
    ARCHIVED = "archived"


class Gender(StrEnum):
    WOMEN = "women"
    MEN = "men"
    UNISEX = "unisex"


class ReviewSubject(StrEnum):
    BRAND_PROFILE = "brand_profile"
    PRODUCT = "product"


class ReviewStatus(StrEnum):
    PENDING = "pending"
    APPROVED = "approved"
    REJECTED = "rejected"
    WITHDRAWN = "withdrawn"


class ReviewReasonCode(StrEnum):
    """Why a reviewer sent something back, picked from a list beside the free-text reason."""

    PHOTOS = "photos"
    TRY_ON_PHOTOS = "try_on_photos"
    PRICE = "price"
    CATEGORY = "category"
    PROHIBITED = "prohibited"
    DESCRIPTION = "description"
    BRAND_IMAGES = "brand_images"
    CONTACT_DETAILS = "contact_details"
    OTHER = "other"


class ReviewAction(StrEnum):
    SUBMITTED = "submitted"
    APPROVED = "approved"
    REJECTED = "rejected"
    WITHDRAWN = "withdrawn"
    REOPENED = "reopened"


def _one_of(column: str, values: type[StrEnum]) -> str:
    """The SQL for a check constraint that limits `column` to the values of an enum.

    Enums are plain text columns with a check constraint, so adding a value is a migration of
    that constraint and not of a Postgres enum type.
    """
    return f"{column} IN ({', '.join(repr(member.value) for member in values)})"


def _created_at() -> Mapped[datetime]:
    return mapped_column(DateTime(timezone=True), server_default=func.now())


def _updated_at() -> Mapped[datetime]:
    return mapped_column(DateTime(timezone=True), server_default=func.now(), onupdate=func.now())


class Vendor(Base):
    """A vendor company. Starts `pending`; an admin approves, rejects or suspends it (Phase 3).

    Money is integer paise (ADR 0003). `status_changed_by` is an identity-api admin id: another
    database, so no foreign key.
    """

    __tablename__ = "vendors"
    __table_args__ = (
        # Stored trimmed and lower-cased (as the ORM normalises it), so the unique constraint is
        # case-insensitive at the database level.
        CheckConstraint("email = lower(btrim(email))", name="email_lower"),
        CheckConstraint("slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'", name="slug_format"),
        CheckConstraint("length(btrim(name)) > 0", name="name_not_blank"),
        CheckConstraint("price_min_paise >= 0", name="price_min_not_negative"),
        CheckConstraint("price_max_paise >= price_min_paise", name="price_range"),
        CheckConstraint(_one_of("status", VendorStatus), name="status_values"),
    )
    # Fetch server-generated values (`updated_at` on UPDATE) in the same statement via RETURNING.
    # Otherwise they are expired after a flush, and reading them lazy-loads, which raises
    # MissingGreenlet on an AsyncSession.
    __mapper_args__ = {"eager_defaults": True}

    id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), primary_key=True, server_default=text("gen_random_uuid()")
    )
    name: Mapped[str] = mapped_column(String(200))
    slug: Mapped[str] = mapped_column(String(80), unique=True)
    email: Mapped[str] = mapped_column(String(320), unique=True)
    phone: Mapped[str] = mapped_column(String(32))
    contact_name: Mapped[str] = mapped_column(String(200))
    # Sign-up no longer asks for these (#288): null for brands that signed up without them.
    product_type: Mapped[str | None] = mapped_column(String(100))
    website_or_instagram: Mapped[str | None] = mapped_column(String(300))
    price_min_paise: Mapped[int | None] = mapped_column(BigInteger)
    price_max_paise: Mapped[int | None] = mapped_column(BigInteger)
    # When the brand agreed that its price on Shazlo is never higher than elsewhere; null for
    # brands that signed up before that was asked.
    price_rule_accepted_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    status: Mapped[str] = mapped_column(
        String(16), server_default=text(f"'{VendorStatus.PENDING}'")
    )
    status_reason: Mapped[str | None] = mapped_column(Text)
    status_changed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    status_changed_by: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True))
    created_at: Mapped[datetime] = _created_at()
    updated_at: Mapped[datetime] = _updated_at()

    @validates("email")
    def _normalise_email(self, _key: str, value: str) -> str:
        return value.strip().lower()


class VendorStatusEvent(Base):
    """Append-only audit of every vendor status change. A database trigger refuses UPDATE and
    DELETE, and the vendor cannot be deleted while it has events (RESTRICT)."""

    __tablename__ = "vendor_status_events"
    __table_args__ = (
        CheckConstraint(_one_of("to_status", VendorStatus), name="to_status_values"),
        # NULL from_status is the creation of the vendor.
        CheckConstraint(
            f"from_status IS NULL OR {_one_of('from_status', VendorStatus)}",
            name="from_status_values",
        ),
        CheckConstraint(_one_of("actor_type", ActorType), name="actor_type_values"),
        # An admin or a vendor user acted as someone; only the system acts as nobody.
        CheckConstraint("actor_type = 'system' OR actor_id IS NOT NULL", name="actor_id_required"),
        Index("ix_vendor_status_events_vendor_id_id", "vendor_id", "id"),
        # The admins' summary: the latest application decisions, and those since midnight (#335).
        Index("ix_vendor_status_events_created_at", "created_at"),
    )

    id: Mapped[int] = mapped_column(BigInteger, Identity(), primary_key=True)
    vendor_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("vendors.id", ondelete="RESTRICT")
    )
    from_status: Mapped[str | None] = mapped_column(String(16))
    to_status: Mapped[str] = mapped_column(String(16))
    actor_type: Mapped[str] = mapped_column(String(16))
    actor_id: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True))
    reason: Mapped[str | None] = mapped_column(Text)
    created_at: Mapped[datetime] = _created_at()


class VendorUser(Base):
    """A person who signs in for a vendor.

    `password_hash` stays NULL until an invite is accepted.
    """

    __tablename__ = "vendor_users"
    __table_args__ = (
        CheckConstraint("email = lower(btrim(email))", name="email_lower"),
        CheckConstraint(_one_of("role", VendorUserRole), name="role_values"),
        CheckConstraint(_one_of("status", VendorUserStatus), name="status_values"),
        # Only a user who has not accepted the invite yet (or was disabled before) has no password.
        CheckConstraint(
            "password_hash IS NOT NULL OR status IN ('invited', 'disabled')",
            name="password_set_when_active",
        ),
        Index("ix_vendor_users_vendor_id", "vendor_id"),
        # A vendor has exactly one owner at most.
        Index(
            "uq_vendor_users_one_owner_per_vendor",
            "vendor_id",
            unique=True,
            postgresql_where=text("role = 'owner'"),
        ),
    )
    __mapper_args__ = {"eager_defaults": True}

    id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), primary_key=True, server_default=text("gen_random_uuid()")
    )
    vendor_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("vendors.id", ondelete="RESTRICT")
    )
    email: Mapped[str] = mapped_column(String(320), unique=True)
    password_hash: Mapped[str | None] = mapped_column(Text)
    role: Mapped[str] = mapped_column(String(16))
    status: Mapped[str] = mapped_column(
        String(16), server_default=text(f"'{VendorUserStatus.INVITED}'")
    )
    email_verified_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    terms_accepted_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    last_login_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    # Moved on whenever the user's sessions must end (disabled, enabled again, a new password).
    # A refresh family keeps the value it started with, and refresh refuses any other (0018).
    session_version: Mapped[int] = mapped_column(Integer, server_default=text("0"))
    created_at: Mapped[datetime] = _created_at()
    updated_at: Mapped[datetime] = _updated_at()

    @validates("email")
    def _normalise_email(self, _key: str, value: str) -> str:
        return value.strip().lower()


class AuthToken(Base):
    """A one-time token for email verification, an invite or a password reset.

    Only the SHA-256 of the token (64 hex characters) is stored, never the token.
    """

    __tablename__ = "auth_tokens"
    __table_args__ = (
        CheckConstraint(_one_of("purpose", TokenPurpose), name="purpose_values"),
        CheckConstraint("token_hash ~ '^[0-9a-f]{64}$'", name="token_hash_sha256_hex"),
        Index("ix_auth_tokens_vendor_user_id_purpose", "vendor_user_id", "purpose"),
    )

    id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), primary_key=True, server_default=text("gen_random_uuid()")
    )
    vendor_user_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("vendor_users.id", ondelete="CASCADE")
    )
    purpose: Mapped[str] = mapped_column(String(32))
    token_hash: Mapped[str] = mapped_column(String(64), unique=True)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    used_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    created_at: Mapped[datetime] = _created_at()


class StaffInvite(Base):
    """A staff invite that has not been accepted yet (#378).

    It is *not* a user: `vendor_users.email` is unique across all vendors, so an invite that
    inserted a user row would reserve the address (the invitee's own signup or forgot-password
    would find it taken) and would show the owner, by its absence, which addresses are already
    registered. The `vendor_users` row is created only when the invite is accepted, and the invite
    is deleted then. `email` is deliberately **not** unique (it is unique per vendor only), and
    nothing here is checked against `vendor_users` when it is written.

    Only the SHA-256 of the link's token is stored. A disabled invite has its token replaced by
    an unknown one, so the old link is dead.
    """

    __tablename__ = "staff_invites"
    __table_args__ = (
        CheckConstraint("email = lower(btrim(email))", name="email_lower"),
        CheckConstraint("token_hash ~ '^[0-9a-f]{64}$'", name="token_hash_sha256_hex"),
        UniqueConstraint("vendor_id", "email"),
        Index("ix_staff_invites_vendor_id", "vendor_id"),
    )
    __mapper_args__ = {"eager_defaults": True}

    id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), primary_key=True, server_default=text("gen_random_uuid()")
    )
    vendor_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("vendors.id", ondelete="CASCADE")
    )
    email: Mapped[str] = mapped_column(String(320))
    token_hash: Mapped[str] = mapped_column(String(64), unique=True)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    disabled_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    created_at: Mapped[datetime] = _created_at()

    @validates("email")
    def _normalise_email(self, _key: str, value: str) -> str:
        return value.strip().lower()


class Asset(Base):
    """An uploaded image. The file lives at the provider (Cloudinary); this row is its record.

    `(vendor_id, id)` is unique so other tables can point at an asset with a composite foreign
    key that includes the vendor: that is what stops one vendor from referencing another's file.
    """

    __tablename__ = "assets"
    __table_args__ = (
        CheckConstraint(_one_of("kind", AssetKind), name="kind_values"),
        CheckConstraint(_one_of("provider", AssetProvider), name="provider_values"),
        CheckConstraint(_one_of("status", AssetStatus), name="status_values"),
        CheckConstraint("length(btrim(public_id)) > 0", name="public_id_not_blank"),
        CheckConstraint("url ~ '^https://[^[:space:]]+$'", name="url_https"),
        CheckConstraint("bytes IS NULL OR bytes > 0", name="bytes_positive"),
        CheckConstraint("width IS NULL OR width > 0", name="width_positive"),
        CheckConstraint("height IS NULL OR height > 0", name="height_positive"),
        # The file is only usable once the provider has reported what it received.
        CheckConstraint(
            "status <> 'ready' OR (format IS NOT NULL AND bytes IS NOT NULL "
            "AND width IS NOT NULL AND height IS NOT NULL)",
            name="ready_has_metadata",
        ),
        UniqueConstraint("vendor_id", "id"),
        Index("ix_assets_vendor_id_kind", "vendor_id", "kind"),
    )
    __mapper_args__ = {"eager_defaults": True}

    id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), primary_key=True, server_default=text("gen_random_uuid()")
    )
    vendor_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("vendors.id", ondelete="RESTRICT")
    )
    kind: Mapped[str] = mapped_column(String(16))
    provider: Mapped[str] = mapped_column(
        String(16), server_default=text(f"'{AssetProvider.CLOUDINARY}'")
    )
    public_id: Mapped[str] = mapped_column(String(255), unique=True)
    url: Mapped[str] = mapped_column(String(2048))
    format: Mapped[str | None] = mapped_column(String(16))
    bytes: Mapped[int | None] = mapped_column(BigInteger)
    width: Mapped[int | None] = mapped_column(Integer)
    height: Mapped[int | None] = mapped_column(Integer)
    status: Mapped[str] = mapped_column(String(16), server_default=text(f"'{AssetStatus.PENDING}'"))
    created_by: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("vendor_users.id", ondelete="RESTRICT")
    )
    created_at: Mapped[datetime] = _created_at()
    updated_at: Mapped[datetime] = _updated_at()


class BrandProfile(Base):
    """One version of a vendor's brand page.

    **Layout: one row per version.** A vendor edits a `draft`; submitting it makes it
    `pending_review`; approving makes it the `published` one and the previous `published` row
    `superseded`; rejecting makes it `rejected`. Shoppers only ever see the `published` row, so
    editing never touches what is live, and old versions stay as history.

    Why rows and not two columns or a JSON blob: the database can then enforce "at most one
    draft and one published per vendor" with partial unique indexes, every version keeps its
    own `version` number for the central app's stale-event check, and the profile can point at
    assets through real foreign keys. Phase 3's approval is two UPDATEs in one transaction, in
    this order: the old `published` row to `superseded`, then the approved row to `published`
    (the partial unique index is checked per statement, so the order matters).

    A trigger keeps `version` increasing per vendor and immutable.
    """

    __tablename__ = "brand_profiles"
    __table_args__ = (
        CheckConstraint(_one_of("state", BrandProfileState), name="state_values"),
        CheckConstraint("version >= 1", name="version_positive"),
        CheckConstraint("length(btrim(brand_name)) > 0", name="brand_name_not_blank"),
        CheckConstraint(
            "website_url IS NULL OR website_url ~ '^https://[^[:space:]]+$'", name="website_https"
        ),
        CheckConstraint(
            "instagram_handle IS NULL OR instagram_handle ~ '^[A-Za-z0-9._]{1,30}$'",
            name="instagram_handle_format",
        ),
        # Each category is trimmed, non-empty and at most 80 characters; no duplicates.
        CheckConstraint("is_clean_text_list(categories, 80)", name="categories_clean"),
        # A draft may still be empty; anything submitted needs at least one category.
        CheckConstraint(
            "state = 'draft' OR cardinality(categories) >= 1", name="categories_required_on_submit"
        ),
        CheckConstraint("price_min_paise >= 0", name="price_min_not_negative"),
        CheckConstraint("price_max_paise >= price_min_paise", name="price_range"),
        CheckConstraint("state = 'draft' OR submitted_at IS NOT NULL", name="submitted_at_set"),
        CheckConstraint(
            "(state IN ('published', 'superseded')) = (published_at IS NOT NULL)",
            name="published_at_matches_state",
        ),
        UniqueConstraint("vendor_id", "version"),
        # The target of reviews' composite foreign key, which keeps a review and the profile it
        # is about in the same vendor.
        UniqueConstraint("id", "vendor_id"),
        # A profile may only use assets of its own vendor: the vendor is part of the key.
        ForeignKeyConstraint(
            ["vendor_id", "logo_asset_id"],
            ["assets.vendor_id", "assets.id"],
            name="fk_brand_profiles_logo_asset_id_assets",
            ondelete="RESTRICT",
        ),
        ForeignKeyConstraint(
            ["vendor_id", "banner_asset_id"],
            ["assets.vendor_id", "assets.id"],
            name="fk_brand_profiles_banner_asset_id_assets",
            ondelete="RESTRICT",
        ),
        Index(
            "uq_brand_profiles_one_draft_per_vendor",
            "vendor_id",
            unique=True,
            postgresql_where=text("state = 'draft'"),
        ),
        Index(
            "uq_brand_profiles_one_published_per_vendor",
            "vendor_id",
            unique=True,
            postgresql_where=text("state = 'published'"),
        ),
    )
    __mapper_args__ = {"eager_defaults": True}

    id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), primary_key=True, server_default=text("gen_random_uuid()")
    )
    vendor_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("vendors.id", ondelete="RESTRICT")
    )
    version: Mapped[int] = mapped_column(Integer)
    state: Mapped[str] = mapped_column(
        String(16), server_default=text(f"'{BrandProfileState.DRAFT}'")
    )
    # Content: the limits are the ones of the published contract (ADR 0003).
    brand_name: Mapped[str] = mapped_column(String(120))
    tagline: Mapped[str | None] = mapped_column(String(160))
    about: Mapped[str | None] = mapped_column(String(4000))
    # Where the brand is based ("Ahmedabad, Gujarat"). Not in the central app's contract.
    based_in: Mapped[str | None] = mapped_column(String(120))
    logo_asset_id: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True))
    banner_asset_id: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True))
    website_url: Mapped[str | None] = mapped_column(String(500))
    instagram_handle: Mapped[str | None] = mapped_column(String(30))
    # Text, not varchar(80)[]: a length on an array column silently truncates an element, so the
    # 80-character limit is enforced by the `categories_clean` check, which refuses instead.
    categories: Mapped[list[str]] = mapped_column(ARRAY(Text), server_default=text("'{}'"))
    price_min_paise: Mapped[int] = mapped_column(BigInteger)
    price_max_paise: Mapped[int] = mapped_column(BigInteger)
    submitted_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    published_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    updated_by: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("vendor_users.id", ondelete="RESTRICT")
    )
    created_at: Mapped[datetime] = _created_at()
    updated_at: Mapped[datetime] = _updated_at()


class Product(Base):
    """A product's identity and where it stands. Its content lives in `ProductRevision` rows.

    **Layout: identity here, content in revisions.** An approved product keeps its live content
    while a new revision is edited and reviewed (Phase 3: "editing an approved product creates a
    pending revision instead of changing the live one"). `live_revision_id` is what shoppers see;
    `pending_revision_id` is the revision being edited or reviewed. Both must be revisions of
    this product (composite foreign keys), so a product can never show another's content.

    `version` is the aggregate version the central app uses to ignore stale events; the service
    raises it whenever the live product changes, and the database never lets it go down.
    The SKU is unique per vendor ignoring letter case (`sku_key` is the lower-cased copy the
    unique constraint uses) and stays reserved when the product is archived.
    """

    __tablename__ = "products"
    __table_args__ = (
        CheckConstraint(_one_of("status", ProductStatus), name="status_values"),
        CheckConstraint("version >= 1", name="version_positive"),
        CheckConstraint("length(sku) > 0 AND sku = btrim(sku)", name="sku_clean"),
        # An approved product has something to show.
        CheckConstraint(
            "status <> 'approved' OR live_revision_id IS NOT NULL", name="approved_has_live"
        ),
        # A product that was never approved has no live content.
        CheckConstraint(
            "status NOT IN ('draft', 'pending_review', 'rejected') OR live_revision_id IS NULL",
            name="unapproved_has_no_live",
        ),
        CheckConstraint(
            "live_revision_id IS NULL OR pending_revision_id IS NULL "
            "OR live_revision_id <> pending_revision_id",
            name="live_and_pending_differ",
        ),
        # A product in review has a revision in review (migration 0006).
        CheckConstraint(
            "status <> 'pending_review' OR pending_revision_id IS NOT NULL",
            name="pending_review_has_pending",
        ),
        UniqueConstraint("vendor_id", "sku_key"),
        UniqueConstraint("id", "vendor_id"),
        # Circular with product_revisions: both columns start empty and are filled afterwards.
        ForeignKeyConstraint(
            ["live_revision_id", "id"],
            ["product_revisions.id", "product_revisions.product_id"],
            name="fk_products_live_revision_id_product_revisions",
            ondelete="RESTRICT",
            use_alter=True,
        ),
        ForeignKeyConstraint(
            ["pending_revision_id", "id"],
            ["product_revisions.id", "product_revisions.product_id"],
            name="fk_products_pending_revision_id_product_revisions",
            ondelete="RESTRICT",
            use_alter=True,
        ),
        Index("ix_products_vendor_id_status", "vendor_id", "status"),
    )
    __mapper_args__ = {"eager_defaults": True}

    id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), primary_key=True, server_default=text("gen_random_uuid()")
    )
    vendor_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("vendors.id", ondelete="RESTRICT")
    )
    sku: Mapped[str] = mapped_column(String(64))
    sku_key: Mapped[str] = mapped_column(
        Text, Computed("lower(sku)", persisted=True), nullable=False
    )
    status: Mapped[str] = mapped_column(String(16), server_default=text(f"'{ProductStatus.DRAFT}'"))
    version: Mapped[int] = mapped_column(Integer, server_default=text("1"))
    live_revision_id: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True))
    pending_revision_id: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True))
    created_at: Mapped[datetime] = _created_at()
    updated_at: Mapped[datetime] = _updated_at()


class ProductRevision(Base):
    """One version of a product's content (limits from the published contract, ADR 0003).

    `version` increases per product and never changes (a trigger, like brand profiles); it is
    the version a review refers to. `submitted_at` is NULL while the revision is being edited.
    A revision cannot be submitted without at least one active variant and one image.
    `vendor_id` repeats the product's (a composite foreign key keeps them equal) so the variants
    and images below can be tied to the same vendor.
    """

    __tablename__ = "product_revisions"
    __table_args__ = (
        CheckConstraint("version >= 1", name="version_positive"),
        CheckConstraint("length(btrim(title)) > 0", name="title_not_blank"),
        CheckConstraint("length(btrim(category)) > 0", name="category_not_blank"),
        CheckConstraint(_one_of("gender", Gender), name="gender_values"),
        CheckConstraint("weight_grams IS NULL OR weight_grams > 0", name="weight_positive"),
        CheckConstraint(
            "return_window_days IS NULL OR return_window_days BETWEEN 0 AND 30",
            name="return_window_range",
        ),
        CheckConstraint(
            "NOT returnable OR return_window_days IS NOT NULL", name="return_window_required"
        ),
        CheckConstraint("cardinality(other_colours) <= 2", name="other_colours_max"),
        UniqueConstraint("product_id", "version"),
        UniqueConstraint("id", "product_id"),
        UniqueConstraint("id", "vendor_id"),
        ForeignKeyConstraint(
            ["product_id", "vendor_id"],
            ["products.id", "products.vendor_id"],
            name="fk_product_revisions_product_id_products",
            ondelete="RESTRICT",
        ),
    )
    __mapper_args__ = {"eager_defaults": True}

    id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), primary_key=True, server_default=text("gen_random_uuid()")
    )
    product_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True))
    vendor_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True))
    version: Mapped[int] = mapped_column(Integer)
    title: Mapped[str] = mapped_column(String(200))
    description: Mapped[str | None] = mapped_column(String(4000))
    # Empty on a draft until the seller chooses; needed to submit.
    category: Mapped[str | None] = mapped_column(String(100))
    subcategory: Mapped[str | None] = mapped_column(String(100))
    gender: Mapped[str | None] = mapped_column(String(8))
    # Colour names or `#RRGGBB` codes; the portal draws the swatches.
    main_colour: Mapped[str | None] = mapped_column(String(32))
    other_colours: Mapped[list[str]] = mapped_column(ARRAY(String(32)), server_default=text("'{}'"))
    fabric: Mapped[str | None] = mapped_column(String(80))
    weight_grams: Mapped[int | None] = mapped_column(Integer)
    returnable: Mapped[bool] = mapped_column(Boolean, server_default=text("false"))
    return_window_days: Mapped[int | None] = mapped_column(Integer)
    submitted_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    created_by: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("vendor_users.id", ondelete="RESTRICT")
    )
    created_at: Mapped[datetime] = _created_at()
    updated_at: Mapped[datetime] = _updated_at()


class ProductVariant(Base):
    """A sellable variant of a product: its identity (SKU, size, colour).

    The identity is stable across revisions, so `id` can be the contract's `variant_id` and the
    central app can update the same variant. What may change between revisions (price, MRP,
    stock, whether it is offered) is in `ProductRevisionVariant`. The SKU is unique per vendor
    ignoring letter case; two vendors may use the same. An empty `size` or `color` means "none"
    (and keeps `(product, size, color)` unique).
    """

    __tablename__ = "product_variants"
    __table_args__ = (
        CheckConstraint("length(sku) > 0 AND sku = btrim(sku)", name="sku_clean"),
        UniqueConstraint("vendor_id", "sku_key"),
        UniqueConstraint("product_id", "size", "color"),
        UniqueConstraint("id", "product_id"),
        ForeignKeyConstraint(
            ["product_id", "vendor_id"],
            ["products.id", "products.vendor_id"],
            name="fk_product_variants_product_id_products",
            ondelete="RESTRICT",
        ),
    )
    __mapper_args__ = {"eager_defaults": True}

    id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), primary_key=True, server_default=text("gen_random_uuid()")
    )
    product_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True))
    vendor_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True))
    sku: Mapped[str] = mapped_column(String(64))
    sku_key: Mapped[str] = mapped_column(
        Text, Computed("lower(sku)", persisted=True), nullable=False
    )
    size: Mapped[str] = mapped_column(String(32), server_default=text("''"))
    color: Mapped[str] = mapped_column(String(32), server_default=text("''"))
    created_at: Mapped[datetime] = _created_at()


class ProductRevisionVariant(Base):
    """What a revision says about a variant: its price and MRP (integer paise) and whether it
    is offered. Both foreign keys carry the product, so a revision can only list variants of its
    own product."""

    __tablename__ = "product_revision_variants"
    __table_args__ = (
        CheckConstraint("price_paise > 0", name="price_positive"),
        CheckConstraint("stock BETWEEN 0 AND 1000000", name="stock_range"),
        CheckConstraint("mrp_paise >= price_paise", name="mrp_at_least_price"),
        ForeignKeyConstraint(
            ["revision_id", "product_id"],
            ["product_revisions.id", "product_revisions.product_id"],
            name="fk_product_revision_variants_revision_id_product_revisions",
            ondelete="CASCADE",
        ),
        ForeignKeyConstraint(
            ["variant_id", "product_id"],
            ["product_variants.id", "product_variants.product_id"],
            name="fk_product_revision_variants_variant_id_product_variants",
            ondelete="RESTRICT",
        ),
        Index("ix_product_revision_variants_variant_id", "variant_id"),
    )
    __mapper_args__ = {"eager_defaults": True}

    revision_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), primary_key=True)
    variant_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), primary_key=True)
    product_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True))
    # Empty on a draft until the seller prices it; needed to submit.
    price_paise: Mapped[int | None] = mapped_column(BigInteger)
    mrp_paise: Mapped[int | None] = mapped_column(BigInteger)
    stock: Mapped[int] = mapped_column(Integer, server_default=text("0"))
    is_active: Mapped[bool] = mapped_column(Boolean, server_default=text("true"))
    created_at: Mapped[datetime] = _created_at()
    updated_at: Mapped[datetime] = _updated_at()


def _size_keys(table: str) -> tuple[ForeignKeyConstraint, ForeignKeyConstraint]:
    """A row about a size carries its product and vendor, and they must be the size's own."""
    return (
        ForeignKeyConstraint(
            ["variant_id", "product_id"],
            ["product_variants.id", "product_variants.product_id"],
            name=f"fk_{table}_variant_id_product_variants",
            ondelete="RESTRICT",
        ),
        ForeignKeyConstraint(
            ["product_id", "vendor_id"],
            ["products.id", "products.vendor_id"],
            name=f"fk_{table}_product_id_products",
            ondelete="RESTRICT",
        ),
    )


class VariantCurrentValue(Base):
    """A value of a live size changed without a review (#437). It counts over a revision
    submitted before the change (services/current_values.py), so approving a later one replaces
    it. Stock only for now; each value has its own who and when."""

    __tablename__ = "variant_current_values"
    __table_args__ = (
        CheckConstraint("stock BETWEEN 0 AND 1000000", name="stock_range"),
        CheckConstraint(
            "num_nulls(stock, stock_changed_at, stock_changed_by) IN (0, 3)",
            name="stock_complete",
        ),
        *_size_keys("variant_current_values"),
        Index("ix_variant_current_values_product_id", "product_id"),
        Index("ix_variant_current_values_vendor_id", "vendor_id"),
    )

    variant_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), primary_key=True)
    product_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True))
    vendor_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True))
    stock: Mapped[int | None] = mapped_column(Integer)
    stock_changed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    stock_changed_by: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("vendor_users.id", ondelete="RESTRICT")
    )


class VariantValueChange(Base):
    """The history of those changes, one row per field. Append-only (a database trigger)."""

    __tablename__ = "variant_value_changes"
    __table_args__ = (
        CheckConstraint("field IN ('stock')", name="field_values"),
        *_size_keys("variant_value_changes"),
        Index("ix_variant_value_changes_vendor_id_variant_id", "vendor_id", "variant_id"),
    )

    id: Mapped[int] = mapped_column(BigInteger, Identity(), primary_key=True)
    variant_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True))
    product_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True))
    vendor_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True))
    field: Mapped[str] = mapped_column(String(16))
    old_value: Mapped[int | None] = mapped_column(BigInteger)
    new_value: Mapped[int | None] = mapped_column(BigInteger)
    changed_by: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("vendor_users.id", ondelete="RESTRICT")
    )
    changed_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))


class ProductImage(Base):
    """An ordered image of a revision. At most 13 (`position` 1 to 13, unique per revision), with
    the slot it fills (`angle`, empty on photos from before slots).

    The asset must belong to the same vendor as the revision: `(vendor_id, asset_id)` is a
    composite foreign key to `assets (vendor_id, id)`, and `(revision_id, vendor_id)` ties the
    row to the revision's vendor.
    """

    __tablename__ = "product_images"
    __table_args__ = (
        CheckConstraint("position BETWEEN 1 AND 13", name="position_range"),
        CheckConstraint(
            "angle IN ('front', 'back', 'detail', 'worn', 'extra', 'tryon')", name="angle_values"
        ),
        UniqueConstraint("revision_id", "position"),
        Index(
            "uq_product_images_named_angle",
            "revision_id",
            "angle",
            unique=True,
            postgresql_where=text("angle IN ('front', 'back', 'detail', 'worn')"),
        ),
        ForeignKeyConstraint(
            ["revision_id", "vendor_id"],
            ["product_revisions.id", "product_revisions.vendor_id"],
            name="fk_product_images_revision_id_product_revisions",
            ondelete="CASCADE",
        ),
        ForeignKeyConstraint(
            ["vendor_id", "asset_id"],
            ["assets.vendor_id", "assets.id"],
            name="fk_product_images_asset_id_assets",
            ondelete="RESTRICT",
        ),
        Index("ix_product_images_asset_id", "asset_id"),
    )

    id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), primary_key=True, server_default=text("gen_random_uuid()")
    )
    revision_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True))
    vendor_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True))
    asset_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True))
    position: Mapped[int] = mapped_column(Integer)
    alt_text: Mapped[str | None] = mapped_column(String(200))
    angle: Mapped[str | None] = mapped_column(String(8))
    created_at: Mapped[datetime] = _created_at()


class Review(Base):
    """An admin's review of one version of something a vendor submitted.

    A review points at the **exact version row**: a `brand_profile` (one row per version) or a
    `product_revision`. So "the version reviewed" is that row's `version`, the reference is a
    real foreign key (a polymorphic `subject_id` could not be one), and a later edit can never
    change what was reviewed. Exactly one of the two references is set. Each is a composite
    key with `vendor_id`, so a review and its subject always belong to the same vendor.

    The reviewer is an identity-api admin: only their UUID is stored (another database, so no
    foreign key), and it always comes from the verified token, never from the request body.
    """

    __tablename__ = "reviews"
    __table_args__ = (
        CheckConstraint(_one_of("subject", ReviewSubject), name="subject_values"),
        CheckConstraint(_one_of("status", ReviewStatus), name="status_values"),
        # Exactly one subject, and it matches `subject`.
        CheckConstraint(
            "(subject = 'brand_profile' AND brand_profile_id IS NOT NULL "
            "AND product_revision_id IS NULL) "
            "OR (subject = 'product' AND product_revision_id IS NOT NULL "
            "AND brand_profile_id IS NULL)",
            name="one_subject",
        ),
        # A rejection says why.
        CheckConstraint(
            "status <> 'rejected' OR coalesce(reason, '') ~ '\\S'",
            name="rejected_needs_reason",
        ),
        # The reason's category is one of the list, and only a rejection has one.
        CheckConstraint(_one_of("reason_code", ReviewReasonCode), name="reason_code_values"),
        CheckConstraint(
            "reason_code IS NULL OR status = 'rejected'", name="reason_code_only_rejected"
        ),
        # An admin's decision names the admin and the time.
        CheckConstraint(
            "status NOT IN ('approved', 'rejected') "
            "OR (reviewer_id IS NOT NULL AND decided_at IS NOT NULL)",
            name="decision_needs_reviewer",
        ),
        # A withdrawal is the vendor's: it has a time but no reviewer. A pending review has
        # neither, so reopening one clears both.
        CheckConstraint(
            "status <> 'withdrawn' OR (reviewer_id IS NULL AND decided_at IS NOT NULL)",
            name="withdrawn_shape",
        ),
        CheckConstraint(
            "status <> 'pending' OR (reviewer_id IS NULL AND decided_at IS NULL)",
            name="pending_shape",
        ),
        CheckConstraint("decided_at IS NULL OR decided_at >= submitted_at", name="decided_after"),
        ForeignKeyConstraint(
            ["brand_profile_id", "vendor_id"],
            ["brand_profiles.id", "brand_profiles.vendor_id"],
            name="fk_reviews_brand_profile_id_brand_profiles",
            ondelete="RESTRICT",
        ),
        ForeignKeyConstraint(
            ["product_revision_id", "vendor_id"],
            ["product_revisions.id", "product_revisions.vendor_id"],
            name="fk_reviews_product_revision_id_product_revisions",
            ondelete="RESTRICT",
        ),
        # At most one pending review per version of each kind of subject.
        Index(
            "uq_reviews_one_pending_per_brand_profile",
            "brand_profile_id",
            unique=True,
            postgresql_where=text("status = 'pending'"),
        ),
        Index(
            "uq_reviews_one_pending_per_product_revision",
            "product_revision_id",
            unique=True,
            postgresql_where=text("status = 'pending'"),
        ),
        # Phase 3's queue: oldest pending first; and a vendor's reviews by status.
        Index(
            "ix_reviews_pending_submitted_at",
            "submitted_at",
            postgresql_where=text("status = 'pending'"),
        ),
        Index("ix_reviews_vendor_id_status", "vendor_id", "status"),
        Index("ix_reviews_status_submitted_at", "status", "submitted_at"),
        # The admins' summary: decided today, and the latest decisions (#335).
        Index("ix_reviews_decided_at", "decided_at"),
        # Full indexes for the two subject foreign keys (the unique ones above are partial).
        Index("ix_reviews_brand_profile_id", "brand_profile_id"),
        Index("ix_reviews_product_revision_id", "product_revision_id"),
    )
    __mapper_args__ = {"eager_defaults": True}

    id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), primary_key=True, server_default=text("gen_random_uuid()")
    )
    vendor_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("vendors.id", ondelete="RESTRICT")
    )
    subject: Mapped[str] = mapped_column(String(16))
    brand_profile_id: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True))
    product_revision_id: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True))
    status: Mapped[str] = mapped_column(
        String(16), server_default=text(f"'{ReviewStatus.PENDING}'")
    )
    submitted_by: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("vendor_users.id", ondelete="RESTRICT")
    )
    submitted_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now()
    )
    reviewer_id: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True))
    decided_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    reason: Mapped[str | None] = mapped_column(Text)
    reason_code: Mapped[str | None] = mapped_column(String(24))
    created_at: Mapped[datetime] = _created_at()
    updated_at: Mapped[datetime] = _updated_at()


class ReviewEvent(Base):
    """Append-only audit trail of every step of a review. A database trigger refuses UPDATE,
    DELETE and TRUNCATE, so even a bug in the application cannot rewrite history; a review with
    events cannot be deleted (RESTRICT). `actor_id` is the vendor user or the admin (no foreign
    key to an admin: another database); only the system acts as nobody."""

    __tablename__ = "review_events"
    __table_args__ = (
        CheckConstraint(_one_of("action", ReviewAction), name="action_values"),
        CheckConstraint(_one_of("actor_type", ActorType), name="actor_type_values"),
        CheckConstraint("actor_type = 'system' OR actor_id IS NOT NULL", name="actor_id_required"),
        CheckConstraint(
            "action <> 'rejected' OR coalesce(reason, '') ~ '\\S'",
            name="rejected_needs_reason",
        ),
        Index("ix_review_events_review_id_id", "review_id", "id"),
    )

    id: Mapped[int] = mapped_column(BigInteger, Identity(), primary_key=True)
    review_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("reviews.id", ondelete="RESTRICT")
    )
    action: Mapped[str] = mapped_column(String(16))
    actor_type: Mapped[str] = mapped_column(String(16))
    actor_id: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True))
    reason: Mapped[str | None] = mapped_column(Text)
    # What the decision changed: the thing reviewed before and after, as JSON. None for events
    # that need nothing more, such as a submission.
    detail: Mapped[dict[str, Any] | None] = mapped_column(JSONB)
    created_at: Mapped[datetime] = _created_at()


class OutboxAggregate(StrEnum):
    BRAND_PROFILE = "brand_profile"
    PRODUCT = "product"
    VENDOR = "vendor"
    # A vendor's agreed commission rate (#455). Its id is the vendor's, its versions its own.
    COMMISSION = "commission"


class OutboxEventType(StrEnum):
    BRAND_PROFILE_PUBLISHED = "brand_profile.published"
    BRAND_PROFILE_UNPUBLISHED = "brand_profile.unpublished"
    PRODUCT_PUBLISHED = "product.published"
    PRODUCT_UNPUBLISHED = "product.unpublished"
    VENDOR_STATUS_CHANGED = "vendor.status_changed"
    VENDOR_COMMISSION_CHANGED = "vendor.commission_changed"


class OutboxStatus(StrEnum):
    PENDING = "pending"
    SENDING = "sending"
    SENT = "sent"
    DEAD = "dead"


# The central app refuses a body over 256 KB (413); the database is a backstop for the builders.
MAX_OUTBOX_PAYLOAD_BYTES = 262_144


class OutboxEvent(Base):
    """An event for the central app, written in the same transaction as what it announces
    (ADR 0003, section 5), so an approval and its event are saved together or not at all.

    `id` is the `event_id` the central app de-duplicates on. `version` is the aggregate's
    version: the central app applies an event only if it is higher than the one it holds, and the
    worker sends one aggregate's events one at a time in version order. `payload` is the whole
    event body (the full state of the aggregate), exactly as it will be signed and sent.

    A trigger keeps the content of a row (everything but its delivery state: the status, the
    attempts, `next_attempt_at`, `locked_at`, `claim_token`, `last_error` and `sent_at`) from ever
    changing, makes `sent` final, and allows only the worker's path between statuses: pending to
    sending, sending to pending, sent or dead, and dead back to pending (an admin's retry).
    """

    __tablename__ = "outbox_events"
    __table_args__ = (
        CheckConstraint(_one_of("aggregate_type", OutboxAggregate), name="aggregate_type_values"),
        CheckConstraint(_one_of("event_type", OutboxEventType), name="event_type_values"),
        CheckConstraint(_one_of("status", OutboxStatus), name="status_values"),
        # An event is about its own kind of aggregate.
        CheckConstraint(
            "(aggregate_type = 'brand_profile' AND event_type IN "
            "('brand_profile.published', 'brand_profile.unpublished')) "
            "OR (aggregate_type = 'product' AND event_type IN "
            "('product.published', 'product.unpublished')) "
            "OR (aggregate_type = 'vendor' AND event_type = 'vendor.status_changed') "
            "OR (aggregate_type = 'commission' AND event_type = 'vendor.commission_changed')",
            name="event_type_matches_aggregate",
        ),
        # The aggregate of a vendor or commission event is the vendor itself.
        CheckConstraint(
            "aggregate_type NOT IN ('vendor', 'commission') OR aggregate_id = vendor_id",
            name="vendor_event_is_about_the_vendor",
        ),
        CheckConstraint("version >= 1", name="version_positive"),
        CheckConstraint("attempts >= 0", name="attempts_not_negative"),
        CheckConstraint("jsonb_typeof(payload) = 'object'", name="payload_is_object"),
        CheckConstraint(
            f"octet_length(payload::text) <= {MAX_OUTBOX_PAYLOAD_BYTES}", name="payload_size"
        ),
        # What a failure says is kept short: it is a reason, not a copy of the response.
        CheckConstraint(
            "last_error IS NULL OR length(last_error) <= 1000", name="last_error_bounded"
        ),
        CheckConstraint("status <> 'dead' OR last_error IS NOT NULL", name="dead_has_reason"),
        CheckConstraint("(status = 'sent') = (sent_at IS NOT NULL)", name="sent_at_matches_status"),
        CheckConstraint(
            "(status = 'sending') = (locked_at IS NOT NULL)", name="locked_at_matches_status"
        ),
        UniqueConstraint("aggregate_type", "aggregate_id", "version"),
        # The worker's claim: the rows that are due, oldest first.
        Index(
            "ix_outbox_events_due", "next_attempt_at", postgresql_where=text("status = 'pending'")
        ),
        # One vendor's events (the admins' filter, and the fan-out when a vendor is suspended).
        Index("ix_outbox_events_vendor_id_status", "vendor_id", "status"),
        # The admins' view of what is stuck (`dead` first) and the retention job's scan.
        Index("ix_outbox_events_status_created_at", "status", "created_at"),
        # The admins' summary counts what was sent in the last day (#335).
        Index("ix_outbox_events_sent_at", "sent_at"),
    )
    __mapper_args__ = {"eager_defaults": True}

    id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), primary_key=True, server_default=text("gen_random_uuid()")
    )
    # Whose event it is: every event is about one vendor's page, product or account.
    vendor_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("vendors.id", ondelete="RESTRICT")
    )
    aggregate_type: Mapped[str] = mapped_column(String(16))
    aggregate_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True))
    event_type: Mapped[str] = mapped_column(String(32))
    version: Mapped[int] = mapped_column(Integer)
    payload: Mapped[dict[str, Any]] = mapped_column(JSONB)
    status: Mapped[str] = mapped_column(
        String(16), server_default=text(f"'{OutboxStatus.PENDING}'")
    )
    attempts: Mapped[int] = mapped_column(Integer, server_default=text("0"))
    next_attempt_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now()
    )
    locked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    # Who holds a `sending` row: a worker records its result only while the row still carries the
    # token it claimed it with, so a row the sweeper gave to another worker is not overwritten.
    claim_token: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True))
    last_error: Mapped[str | None] = mapped_column(Text)
    created_at: Mapped[datetime] = _created_at()
    sent_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class OutboxLogKind(StrEnum):
    ATTEMPT = "attempt"  # the worker tried to deliver the event
    RETRY = "retry"  # an admin put a dead event back


class OutboxEventLog(Base):
    """What happened to an outbox event, one row per step: each delivery attempt (what came of
    it) and each retry an admin asked for (with the admin's id). Gone with its event."""

    __tablename__ = "outbox_event_log"
    __table_args__ = (
        CheckConstraint(_one_of("kind", OutboxLogKind), name="kind_values"),
        # A retry is somebody's: the admin who asked for it.
        CheckConstraint("kind <> 'retry' OR actor_id IS NOT NULL", name="retry_has_actor"),
        # A reason, not a copy of the response.
        CheckConstraint("length(outcome) <= 1000", name="outcome_bounded"),
        Index("ix_outbox_event_log_event_id_id", "event_id", "id"),
    )

    id: Mapped[int] = mapped_column(BigInteger, Identity(), primary_key=True)
    event_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("outbox_events.id", ondelete="CASCADE")
    )
    kind: Mapped[str] = mapped_column(String(16))
    outcome: Mapped[str] = mapped_column(Text)
    actor_id: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True))
    created_at: Mapped[datetime] = _created_at()


class AppDeploymentMarker(Base):
    """What each app was started with that the other must share (ADR 0011, #338): a fingerprint of
    `REDIS_URL` (never the URL, which holds a password) and `OUTBOX_EVENTS_ENABLED`. One row per
    app, written at its startup; `/ready` compares it with the other app's row."""

    __tablename__ = "app_deployment_markers"
    __table_args__ = (CheckConstraint("app IN ('seller', 'admin')", name="app_values"),)

    app: Mapped[str] = mapped_column(String(16), primary_key=True)
    redis_fingerprint: Mapped[str] = mapped_column(String(64))
    outbox_events_enabled: Mapped[bool] = mapped_column(Boolean)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now()
    )


# --- Store details, commission and size charts (#265) -------------------------------------------


class Sells(StrEnum):
    WOMEN = "women"
    MEN = "men"
    BOTH = "both"


class ReturnCondition(StrEnum):
    UNWORN_WITH_TAGS = "unworn_with_tags"
    ANY_REASON = "any_reason"
    DAMAGED_OR_WRONG = "damaged_or_wrong"


class PayoutMethod(StrEnum):
    BANK = "bank"
    UPI = "upi"


# A payout is nothing, a whole bank account or a whole UPI ID: never a mix of the two.
PAYOUT_WHOLE = (
    "(payout_method IS NULL AND payout_secret IS NULL AND payout_key_id IS NULL "
    "AND payout_holder_name IS NULL AND payout_account_last4 IS NULL "
    "AND payout_ifsc IS NULL AND payout_bank_name IS NULL AND payout_upi_masked IS NULL) "
    "OR (payout_method = 'bank' AND payout_secret IS NOT NULL AND payout_key_id IS NOT NULL "
    "AND payout_holder_name IS NOT NULL AND payout_account_last4 ~ '^[0-9]{4}$' "
    "AND payout_ifsc ~ '^[A-Z]{4}0[A-Z0-9]{6}$' AND payout_upi_masked IS NULL) "
    "OR (payout_method = 'upi' AND payout_secret IS NOT NULL AND payout_key_id IS NOT NULL "
    "AND payout_upi_masked IS NOT NULL AND payout_holder_name IS NULL "
    "AND payout_account_last4 IS NULL AND payout_ifsc IS NULL AND payout_bank_name IS NULL)"
)


class StoreDetails(Base):
    """What a brand tells Shazlo about how it sells: the sign-up topics, kept up to date after
    approval. One row per vendor, created by the first save; a missing row means nothing saved.

    Each topic is NULL until its section is saved, and the checks below keep a saved topic whole
    (a return window without its condition, or a bank payout without its account, cannot be
    stored). `delivery` is JSON because its two modes have different shapes; the API validates it.

    **Payouts:** the account number (or UPI ID) is sealed with AES-GCM
    (`services/payout_cipher.py`) into `payout_secret`, bound to this vendor; only the last four
    digits, the IFSC, the bank's name and a masked UPI ID are kept in clear, and they are all the
    API ever shows. None of this is published to the central app.
    """

    __tablename__ = "store_details"
    __table_args__ = (
        CheckConstraint(f"sells IS NULL OR {_one_of('sells', Sells)}", name="sells_values"),
        CheckConstraint("city IS NULL OR length(btrim(city)) >= 2", name="city_not_blank"),
        CheckConstraint(
            "(contact_name IS NULL) = (contact_phone IS NULL) "
            "AND (contact_name IS NULL) = (contact_email IS NULL)",
            name="contact_whole",
        ),
        CheckConstraint(
            "contact_phone IS NULL OR contact_phone ~ '^[6-9][0-9]{9}$'", name="contact_phone"
        ),
        CheckConstraint(
            "delivery IS NULL OR delivery->>'mode' IN ('shazlo', 'own')", name="delivery_mode"
        ),
        CheckConstraint(
            "return_window_days IS NULL OR return_window_days IN (0, 7, 14, 30)",
            name="return_window_values",
        ),
        CheckConstraint(
            f"return_condition IS NULL OR {_one_of('return_condition', ReturnCondition)}",
            name="return_condition_values",
        ),
        CheckConstraint("refund_days IS NULL OR refund_days IN (2, 5, 7)", name="refund_values"),
        # No window saved: nothing. No returns (0): no condition or refund time. Otherwise both.
        CheckConstraint(
            "(return_window_days IS NULL AND return_condition IS NULL AND refund_days IS NULL) "
            "OR (return_window_days = 0 AND return_condition IS NULL AND refund_days IS NULL) "
            "OR (return_window_days > 0 AND return_condition IS NOT NULL "
            "AND refund_days IS NOT NULL)",
            name="returns_whole",
        ),
        CheckConstraint(
            "(pod_cash IS NULL) = (pod_upi IS NULL) AND (pod_cash IS NULL OR pod_cash OR pod_upi)",
            name="pay_on_delivery_whole",
        ),
        CheckConstraint(
            f"payout_method IS NULL OR {_one_of('payout_method', PayoutMethod)}",
            name="payout_method_values",
        ),
        CheckConstraint(PAYOUT_WHOLE, name="payout_whole"),
        CheckConstraint(
            "gstin IS NULL OR gstin ~ '^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$'",
            name="gstin_shape",
        ),
    )
    __mapper_args__ = {"eager_defaults": True}

    vendor_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("vendors.id", ondelete="RESTRICT"), primary_key=True
    )
    sells: Mapped[str | None] = mapped_column(String(8))
    city: Mapped[str | None] = mapped_column(String(80))
    instagram_or_website: Mapped[str | None] = mapped_column(String(300))
    contact_name: Mapped[str | None] = mapped_column(String(200))
    contact_phone: Mapped[str | None] = mapped_column(String(10))
    contact_email: Mapped[str | None] = mapped_column(String(320))
    delivery: Mapped[dict[str, Any] | None] = mapped_column(JSONB)
    return_window_days: Mapped[int | None] = mapped_column(Integer)
    return_condition: Mapped[str | None] = mapped_column(String(20))
    refund_days: Mapped[int | None] = mapped_column(Integer)
    pod_cash: Mapped[bool | None] = mapped_column(Boolean)
    pod_upi: Mapped[bool | None] = mapped_column(Boolean)
    payout_method: Mapped[str | None] = mapped_column(String(4))
    payout_secret: Mapped[bytes | None] = mapped_column(LargeBinary)
    payout_key_id: Mapped[str | None] = mapped_column(String(64))
    payout_holder_name: Mapped[str | None] = mapped_column(String(200))
    payout_account_last4: Mapped[str | None] = mapped_column(String(4))
    payout_ifsc: Mapped[str | None] = mapped_column(String(11))
    payout_bank_name: Mapped[str | None] = mapped_column(String(100))
    payout_upi_masked: Mapped[str | None] = mapped_column(String(80))
    legal_name: Mapped[str | None] = mapped_column(String(120))
    gstin: Mapped[str | None] = mapped_column(String(15))
    updated_by: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("vendor_users.id", ondelete="RESTRICT")
    )
    created_at: Mapped[datetime] = _created_at()
    updated_at: Mapped[datetime] = _updated_at()


class CommissionState(StrEnum):
    NOT_SET = "not_set"  # no rate and no proposal
    PROPOSED = "proposed"  # the brand's rate waits for Shazlo
    SENT_BACK = "sent_back"  # Shazlo sent the proposal back with a note
    AGREED = "agreed"  # a rate is in force


COMMISSION_MAX_BPS = 4000  # 40%
COMMISSION_NOTE_MAX = 600


class Commission(Base):
    """The commission agreed with one brand, in basis points (1200 = 12%). There is no default
    rate: a vendor without a row is `not_set`.

    `agreed_bps` is the rate in force and survives a new proposal: a brand that proposes again
    keeps its agreed rate until Shazlo approves the new one. Changes are audited in
    `vendor_change_events` (subject `commission`).
    """

    __tablename__ = "commissions"
    __table_args__ = (
        CheckConstraint(_one_of("state", CommissionState), name="state_values"),
        CheckConstraint(
            f"agreed_bps IS NULL OR agreed_bps BETWEEN 0 AND {COMMISSION_MAX_BPS}",
            name="agreed_range",
        ),
        CheckConstraint(
            f"proposed_bps IS NULL OR proposed_bps BETWEEN 0 AND {COMMISSION_MAX_BPS}",
            name="proposed_range",
        ),
        CheckConstraint(
            f"note IS NULL OR length(note) <= {COMMISSION_NOTE_MAX}", name="note_bounded"
        ),
        CheckConstraint(
            "(state = 'not_set' AND agreed_bps IS NULL AND proposed_bps IS NULL AND note IS NULL) "
            "OR (state = 'proposed' AND proposed_bps IS NOT NULL AND note IS NULL) "
            "OR (state = 'sent_back' AND proposed_bps IS NOT NULL AND note IS NOT NULL) "
            "OR (state = 'agreed' AND agreed_bps IS NOT NULL AND proposed_bps IS NULL)",
            name="state_whole",
        ),
        # The admin list filters by state ("rates to review").
        Index("ix_commissions_state", "state"),
    )
    __mapper_args__ = {"eager_defaults": True}

    vendor_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("vendors.id", ondelete="RESTRICT"), primary_key=True
    )
    state: Mapped[str] = mapped_column(String(10))
    agreed_bps: Mapped[int | None] = mapped_column(Integer)
    proposed_bps: Mapped[int | None] = mapped_column(Integer)
    note: Mapped[str | None] = mapped_column(Text)
    # When `agreed_bps` was last changed. Set by a trigger (migration 0022), never by the app.
    agreed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    created_at: Mapped[datetime] = _created_at()
    updated_at: Mapped[datetime] = _updated_at()


class SizeChartGroup(StrEnum):
    BOTTOMS = "bottoms"
    TOPS = "tops"
    DRESSES = "dresses"
    JACKETS = "jackets"


class SizeChart(Base):
    """A brand's size chart for one group of product types ("used for all your shirts"):
    centimetres by size and measurement, and/or a photo of the brand's own chart.

    The photo is one of the vendor's own assets (composite foreign key), never a URL from the
    request.
    """

    __tablename__ = "size_charts"
    __table_args__ = (
        CheckConstraint(_one_of("size_group", SizeChartGroup), name="size_group_values"),
        CheckConstraint("jsonb_typeof(measurements) = 'object'", name="measurements_object"),
        ForeignKeyConstraint(
            ["vendor_id", "photo_asset_id"],
            ["assets.vendor_id", "assets.id"],
            name="fk_size_charts_photo_asset_id_assets",
            ondelete="RESTRICT",
        ),
    )
    __mapper_args__ = {"eager_defaults": True}

    vendor_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("vendors.id", ondelete="RESTRICT"), primary_key=True
    )
    size_group: Mapped[str] = mapped_column(String(10), primary_key=True)
    measurements: Mapped[dict[str, Any]] = mapped_column(JSONB)
    photo_asset_id: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True))
    updated_by: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("vendor_users.id", ondelete="RESTRICT")
    )
    created_at: Mapped[datetime] = _created_at()
    updated_at: Mapped[datetime] = _updated_at()


class ChangeSubject(StrEnum):
    BRAND = "brand"
    CONTACT = "contact"
    DELIVERY = "delivery"
    RETURNS = "returns"
    PAYMENT = "payment"
    PAYOUT = "payout"
    BUSINESS = "business"
    COMMISSION = "commission"
    SIZE_CHART = "size_chart"


class VendorChangeEvent(Base):
    """Append-only audit of changes to a vendor's store details, commission and size charts:
    who changed which part, and when. A trigger refuses UPDATE, DELETE and TRUNCATE.

    `detail` holds only what is safe to keep: the masked payout, the commission rates and note,
    the size group. Contact details are not copied here.
    """

    __tablename__ = "vendor_change_events"
    __table_args__ = (
        CheckConstraint(_one_of("subject", ChangeSubject), name="subject_values"),
        CheckConstraint(_one_of("actor_type", ActorType), name="actor_type_values"),
        CheckConstraint("actor_type = 'system' OR actor_id IS NOT NULL", name="actor_id_required"),
        CheckConstraint("length(action) BETWEEN 1 AND 32", name="action_bounded"),
        Index("ix_vendor_change_events_vendor_id_id", "vendor_id", "id"),
        # The admins' summary: the latest commission decisions (#335).
        Index("ix_vendor_change_events_subject_created_at", "subject", "created_at"),
    )

    id: Mapped[int] = mapped_column(BigInteger, Identity(), primary_key=True)
    vendor_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("vendors.id", ondelete="RESTRICT")
    )
    subject: Mapped[str] = mapped_column(String(16))
    action: Mapped[str] = mapped_column(String(32))
    actor_type: Mapped[str] = mapped_column(String(16))
    # A vendor user's id, or an identity-api admin's (another database, so no foreign key).
    actor_id: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True))
    detail: Mapped[dict[str, Any] | None] = mapped_column(JSONB)
    created_at: Mapped[datetime] = _created_at()


# --- The read copy of Core's orders (ADR 0008), written only by the events app ----------------


class OrderStatus(StrEnum):
    PLACED = "placed"
    CONFIRMED = "confirmed"
    SHIPPED = "shipped"
    DELIVERED = "delivered"
    CANCELLED = "cancelled"
    RETURN_REQUESTED = "return_requested"
    RETURNED = "returned"
    REFUNDED = "refunded"


class PaymentMethod(StrEnum):
    COD = "cod"
    UPI_ON_DELIVERY = "upi_on_delivery"
    ONLINE = "online"


class PaymentStatus(StrEnum):
    PENDING = "pending"
    PAID = "paid"
    FAILED = "failed"
    REFUNDED = "refunded"


class InboxEvent(Base):
    """Every event taken from Core, so a repeated one changes nothing. No payload is kept."""

    __tablename__ = "inbox_events"
    __table_args__ = (Index("ix_inbox_events_aggregate_id", "aggregate_id"),)

    event_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), primary_key=True)
    type: Mapped[str] = mapped_column(String(64))
    # The order (the first one of a payment), or the customer of `customer.deleted`.
    aggregate_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True))
    version: Mapped[int] = mapped_column(Integer)
    received_at: Mapped[datetime] = _created_at()
    processed_at: Mapped[datetime] = _created_at()  # applied in the same transaction


class VendorOrderFact(Base):
    """What one event said about one order, kept even before the order itself has arrived. The
    order's changing columns are worked out from these (services/order_events.py)."""

    __tablename__ = "vendor_order_facts"

    order_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), primary_key=True)
    event_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("inbox_events.event_id", ondelete="RESTRICT"),
        primary_key=True,
    )
    version: Mapped[int | None] = mapped_column(Integer)
    to_status: Mapped[str | None] = mapped_column(String(24))
    payment_status: Mapped[str | None] = mapped_column(String(16))
    reason: Mapped[str | None] = mapped_column(Text)
    occurred_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    overdue_due_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class VendorDeletedCustomer(Base):
    """Customers Core has deleted: an order of theirs that arrives later holds no details."""

    __tablename__ = "vendor_deleted_customers"

    customer_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), primary_key=True)
    received_at: Mapped[datetime] = _created_at()


class VendorOrder(Base):
    """The portal's read-only copy of one vendor's order. Core's ids and numbers, and the money
    and commission exactly as Core recorded them."""

    __tablename__ = "vendor_orders"
    __table_args__ = (
        CheckConstraint(_one_of("status", OrderStatus), name="status_values"),
        CheckConstraint(_one_of("payment_status", PaymentStatus), name="payment_status_values"),
        CheckConstraint(_one_of("payment_method", PaymentMethod), name="payment_method_values"),
        CheckConstraint(
            "subtotal_paise >= 0 AND delivery_fee_paise >= 0 AND total_paise >= 0 "
            "AND commission_paise >= 0 AND vendor_net_paise >= 0",
            name="money_not_negative",
        ),
        CheckConstraint("commission_bps BETWEEN 0 AND 10000", name="commission_bps_range"),
        Index("ix_vendor_orders_vendor_id_status_placed_at", "vendor_id", "status", "placed_at"),
        Index("ix_vendor_orders_customer_id", "customer_id"),
    )

    order_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), primary_key=True)
    number: Mapped[str] = mapped_column(String(40), unique=True)
    vendor_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("vendors.id", ondelete="RESTRICT")
    )
    customer_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True))
    status: Mapped[str] = mapped_column(String(24))
    payment_method: Mapped[str] = mapped_column(String(16))
    payment_status: Mapped[str] = mapped_column(String(16))
    subtotal_paise: Mapped[int] = mapped_column(BigInteger)
    delivery_fee_paise: Mapped[int] = mapped_column(BigInteger)
    total_paise: Mapped[int] = mapped_column(BigInteger)
    commission_bps: Mapped[int] = mapped_column(Integer)
    commission_paise: Mapped[int] = mapped_column(BigInteger)
    vendor_net_paise: Mapped[int] = mapped_column(BigInteger)
    # Personal: blanked when Core deletes the customer.
    customer_name: Mapped[str | None] = mapped_column(String(200))
    customer_phone: Mapped[str | None] = mapped_column(String(32))
    address_snapshot: Mapped[dict[str, Any] | None] = mapped_column(JSONB(none_as_null=True))
    placed_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    confirmation_due_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    confirmed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    shipped_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    delivered_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    cancelled_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    cancel_reason: Mapped[str | None] = mapped_column(Text)
    version: Mapped[int] = mapped_column(Integer)


class VendorOrderItem(Base):
    __tablename__ = "vendor_order_items"

    order_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("vendor_orders.order_id", ondelete="RESTRICT"),
        primary_key=True,
    )
    position: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=False)
    product_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True))
    variant_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True))
    title: Mapped[str] = mapped_column(String(300))
    size: Mapped[str | None] = mapped_column(String(40))
    color: Mapped[str | None] = mapped_column(String(60))
    image_url: Mapped[str | None] = mapped_column(String(2000))
    unit_price_paise: Mapped[int] = mapped_column(BigInteger)
    quantity: Mapped[int] = mapped_column(Integer)


class VendorOrderAction(Base):
    """Append-only record of what sellers and admins asked Core to do to an order, and how it
    ended. One request writes two rows with one `command_id`: `requested` before Core is asked,
    then `done`, `refused`, `unconfirmed` or `not_sent`. Core's own audit log has `X-Actor`.

    No foreign key to `vendor_orders`: the copy can be dropped and built again, this cannot.
    A trigger refuses UPDATE, DELETE and TRUNCATE; another limits what the seller login writes.
    """

    __tablename__ = "vendor_order_actions"
    __table_args__ = (
        CheckConstraint("actor_type IN ('admin', 'vendor')", name="actor_type_values"),
        CheckConstraint(
            "result IN ('requested', 'done', 'refused', 'unconfirmed', 'not_sent')",
            name="result_values",
        ),
        Index("ix_vendor_order_actions_vendor_id_order_id", "vendor_id", "order_id"),
        Index("ix_vendor_order_actions_order_id", "order_id"),
    )

    id: Mapped[int] = mapped_column(BigInteger, Identity(), primary_key=True)
    command_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True))
    order_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True))
    vendor_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("vendors.id", ondelete="RESTRICT")
    )
    action: Mapped[str] = mapped_column(String(32))
    actor_type: Mapped[str] = mapped_column(String(16))
    # A vendor user's id, or an identity-api admin's (another database, so no foreign key).
    actor_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True))
    result: Mapped[str] = mapped_column(String(16))
    # Core's error code, when it refused.
    code: Mapped[str | None] = mapped_column(String(64))
    # What was asked (reason, amount, courier). Set on the `requested` row.
    detail: Mapped[dict[str, Any] | None] = mapped_column(JSONB(none_as_null=True))
    created_at: Mapped[datetime] = _created_at()
