import uuid
from datetime import UTC, datetime, timedelta

from sqlalchemy import (
    Boolean,
    CheckConstraint,
    Column,
    DateTime,
    ForeignKey,
    String,
    Table,
    Text,
    func,
    text,
)
from sqlalchemy.dialects.postgresql import UUID
from sqlalchemy.orm import Mapped, mapped_column, relationship, validates

from identity_api.db.base import Base

SUPER_ADMIN = "super_admin"
VENDOR_REVIEWER = "vendor_reviewer"

admin_roles = Table(
    "admin_roles",
    Base.metadata,
    Column(
        "admin_id",
        UUID(as_uuid=True),
        ForeignKey("admins.id", ondelete="CASCADE"),
        primary_key=True,
    ),
    Column(
        "role_name",
        String(64),
        ForeignKey("roles.name", ondelete="RESTRICT", onupdate="CASCADE"),
        primary_key=True,
    ),
)


class Role(Base):
    __tablename__ = "roles"

    # Plain strings such as `super_admin`; new services add `<area>_<role>` names (ADR 0009).
    name: Mapped[str] = mapped_column(String(64), primary_key=True)
    description: Mapped[str] = mapped_column(Text, server_default="")


class Admin(Base):
    __tablename__ = "admins"
    __table_args__ = (
        # Stored trimmed and lower-cased (as the ORM normalises it), so the unique constraint is
        # case-insensitive at the DB level.
        CheckConstraint("email = lower(btrim(email))", name="email_lower"),
    )
    # Fetch server-generated values (`updated_at` on UPDATE) in the same statement via RETURNING.
    # Otherwise they are expired after a flush, and reading them lazy-loads, which raises
    # MissingGreenlet on an AsyncSession.
    __mapper_args__ = {"eager_defaults": True}

    id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), primary_key=True, server_default=text("gen_random_uuid()")
    )
    email: Mapped[str] = mapped_column(String(320), unique=True)
    password_hash: Mapped[str] = mapped_column(Text)
    display_name: Mapped[str] = mapped_column(String(200))
    is_active: Mapped[bool] = mapped_column(Boolean, server_default=text("true"))
    must_change_password: Mapped[bool] = mapped_column(Boolean, server_default=text("true"))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now()
    )
    last_login_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    # Access tokens issued before this moment are refused (set by `end_access_tokens`).
    sessions_valid_after: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))

    roles: Mapped[list[Role]] = relationship(secondary=admin_roles, lazy="selectin")

    def end_access_tokens(self, now: datetime | None = None) -> None:
        """Makes every access token issued up to now stop working.

        Token `iat` has whole-second resolution, so the cut-off is the next whole second: any
        token issued before this call has an `iat` below it. Tokens issued afterwards are given
        an `iat` of at least this moment (`TokenIssuer.issue(min_issued_at=...)`).
        """
        now = now or datetime.now(UTC)
        self.sessions_valid_after = now.replace(microsecond=0) + timedelta(seconds=1)

    @validates("email")
    def _normalise_email(self, _key: str, value: str) -> str:
        return value.strip().lower()
