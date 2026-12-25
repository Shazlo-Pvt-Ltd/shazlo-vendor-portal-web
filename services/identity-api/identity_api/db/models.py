import uuid
from datetime import datetime

from sqlalchemy import (
    Boolean,
    CheckConstraint,
    Column,
    DateTime,
    ForeignKey,
    Integer,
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
        CheckConstraint("session_version >= 0", name="session_version_non_negative"),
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
    # Every identity-api access token carries the version it was issued under, and only a token
    # of the current version is accepted. A password change, a reset and a deactivation add one,
    # which ends every access token issued before them at once instead of when it expires.
    # Change it only under the row lock (`with_for_update`), so two changes never both add one
    # to the same old value.
    session_version: Mapped[int] = mapped_column(Integer, server_default=text("0"))

    roles: Mapped[list[Role]] = relationship(secondary=admin_roles, lazy="selectin")

    @validates("email")
    def _normalise_email(self, _key: str, value: str) -> str:
        return value.strip().lower()
