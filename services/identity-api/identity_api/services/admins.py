import logging
import uuid
from dataclasses import dataclass

from shazlo_security.passwords import PasswordPolicyError, PasswordService, check_password
from shazlo_security.refresh_tokens import RefreshTokenStore
from sqlalchemy import ColumnElement, func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from identity_api.core.errors import ApiError, fixed_error
from identity_api.core.logging import AUDIT_LOGGER
from identity_api.core.settings import Settings
from identity_api.db.models import SUPER_ADMIN, Admin, Role

audit_logger = logging.getLogger(AUDIT_LOGGER)

ADMIN_NOT_FOUND = fixed_error(404, "admin_not_found", "Admin not found")
EMAIL_TAKEN = fixed_error(409, "email_taken", "An admin with this email already exists")
LAST_SUPER_ADMIN = fixed_error(
    409, "last_super_admin", "The last active super_admin cannot be deactivated or lose the role"
)
CANNOT_DEACTIVATE_SELF = fixed_error(
    409, "cannot_deactivate_self", "You cannot deactivate yourself"
)
CANNOT_RESET_SELF = fixed_error(
    409,
    "cannot_reset_self",
    "You cannot reset your own password; change it with the current one",
)
# The acting admin's session or role ended while their request waited. The same answers the
# routes give when it ended before the request (`current_admin`, `require_role`).
ACTOR_SIGNED_OUT = fixed_error(
    401, "unauthorized", "Missing or invalid access token", headers={"WWW-Authenticate": "Bearer"}
)
ACTOR_NOT_SUPER_ADMIN = fixed_error(403, "forbidden", "Your roles do not allow this")
# The unique constraint on admins.email (named by the metadata naming convention).
EMAIL_UNIQUE_CONSTRAINT = "uq_admins_email"


@dataclass(frozen=True)
class Actor:
    """The super_admin who asks for a change, and the `session_version` their token carries."""

    id: uuid.UUID
    session_version: int | None


@dataclass(frozen=True)
class AdminPage:
    items: list[Admin]
    total: int
    limit: int
    offset: int


def violated_constraint(error: IntegrityError) -> str | None:
    """The name of the constraint a database error reports, if the driver exposes it.

    SQLAlchemy wraps asyncpg's error, so the name is on `orig` or on its `__cause__`.
    """
    for candidate in (error.orig, getattr(error.orig, "__cause__", None)):
        name = getattr(candidate, "constraint_name", None)
        if isinstance(name, str):
            return name
        # psycopg keeps it on `diag`.
        name = getattr(getattr(candidate, "diag", None), "constraint_name", None)
        if isinstance(name, str):
            return name
    return None


def _escape_like(value: str) -> str:
    return value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


class AdminService:
    """Admin management (super_admin only). Commits its own changes.

    The routes check that the caller is a signed-in super_admin. Every change checks it again
    under the row locks, because the caller may have been deactivated, reset or demoted while the
    request hashed a password or waited for a lock (`_lock_for_change`). Every committed change
    writes one line to the audit log (`audit`).

    Role changes reach tokens when the next one is issued (within 15 minutes); identity-api
    itself reads roles from the database. Deactivating an admin or resetting their password ends
    every refresh family, so they cannot renew, and every identity-api access token issued
    before. Both follow from moving `session_version` on, which is committed with the change, so
    they hold even if Redis fails afterwards; `revoke_all` then clears the families out of
    Redis. Tokens already exchanged for another service live out their 5 minutes.
    """

    def __init__(
        self,
        settings: Settings,
        passwords: PasswordService,
        refresh_tokens: RefreshTokenStore,
    ) -> None:
        self._settings = settings
        self._passwords = passwords
        self._refresh_tokens = refresh_tokens

    async def list_roles(self, db: AsyncSession) -> list[Role]:
        return list(await db.scalars(select(Role).order_by(Role.name)))

    async def list_admins(
        self,
        db: AsyncSession,
        *,
        limit: int,
        offset: int,
        query: str | None = None,
        role: str | None = None,
        is_active: bool | None = None,
    ) -> AdminPage:
        conditions: list[ColumnElement[bool]] = []
        if query:
            pattern = f"%{_escape_like(query.strip().lower())}%"
            conditions.append(
                Admin.email.like(pattern, escape="\\")
                | func.lower(Admin.display_name).like(pattern, escape="\\")
            )
        if role:
            conditions.append(Admin.roles.any(Role.name == role))
        if is_active is not None:
            conditions.append(Admin.is_active.is_(is_active))
        total = await db.scalar(select(func.count()).select_from(Admin).where(*conditions))
        # The ID breaks ties, so pages never repeat or skip an admin.
        rows = await db.scalars(
            select(Admin)
            .where(*conditions)
            .order_by(Admin.created_at, Admin.id)
            .limit(limit)
            .offset(offset)
        )
        return AdminPage(list(rows), total or 0, limit, offset)

    async def get_admin(self, db: AsyncSession, admin_id: uuid.UUID) -> Admin:
        admin = await db.get(Admin, admin_id)
        if admin is None:
            raise ADMIN_NOT_FOUND
        return admin

    async def create_admin(
        self,
        db: AsyncSession,
        *,
        actor: Actor,
        email: str,
        display_name: str,
        password: str,
        roles: list[str],
    ) -> Admin:
        email = email.strip().lower()
        self._check_password(password, email)
        role_rows = await self._roles(db, roles)
        if await db.scalar(select(Admin.id).where(Admin.email == email)):
            raise EMAIL_TAKEN
        # Hashed before the locks are taken, so that they are held only briefly.
        password_hash = await self._passwords.hash(password)
        await self._lock_for_change(db, actor)
        admin = Admin(
            email=email,
            display_name=display_name.strip(),
            password_hash=password_hash,
            must_change_password=True,
            roles=role_rows,
        )
        db.add(admin)
        try:
            await db.commit()
        except IntegrityError as error:
            await db.rollback()
            # Two requests with the same email can both pass the check above. Any other
            # integrity error is a bug, not a taken email.
            if violated_constraint(error) == EMAIL_UNIQUE_CONSTRAINT:
                raise EMAIL_TAKEN from error
            raise
        audit("admin_created", actor, admin, roles_after=_role_names(admin.roles))
        return admin

    async def update_admin(
        self,
        db: AsyncSession,
        admin_id: uuid.UUID,
        *,
        actor: Actor,
        display_name: str | None = None,
        roles: list[str] | None = None,
        is_active: bool | None = None,
    ) -> Admin:
        role_rows = await self._roles(db, roles) if roles is not None else None
        admin = await self._lock_for_change(db, actor, admin_id)
        if admin is None:
            raise ADMIN_NOT_FOUND
        deactivating = is_active is False and admin.is_active
        reactivating = is_active is True and not admin.is_active
        if deactivating and admin.id == actor.id:
            raise CANNOT_DEACTIVATE_SELF
        loses_super_admin = role_rows is not None and SUPER_ADMIN not in {
            role.name for role in role_rows
        }
        was_active_super_admin = admin.is_active and _is_super_admin(admin)
        if (
            was_active_super_admin
            and (deactivating or loses_super_admin)
            and await self._active_super_admin_count(db) <= 1
        ):
            raise LAST_SUPER_ADMIN

        name_before, active_before = admin.display_name, admin.is_active
        roles_before = _role_names(admin.roles)
        if display_name is not None:
            admin.display_name = display_name.strip()
        if role_rows is not None:
            admin.roles = role_rows
        if is_active is not None:
            admin.is_active = is_active
        if deactivating:
            # Ends their sessions for good: reactivating later does not revive them.
            admin.session_version += 1
        if reactivating:
            # Also clears any family still in Redis, which matters for one left by a deactivation
            # from before `session_version` existed. Nobody is reactivated while that fails.
            await self._refresh_tokens.revoke_all(admin.id)
        await db.commit()
        roles_after = _role_names(admin.roles)
        changed = [
            field
            for field, differs in (
                ("display_name", admin.display_name != name_before),
                ("roles", roles_after != roles_before),
                ("is_active", admin.is_active != active_before),
            )
            if differs
        ]
        if changed:
            audit(
                "admin_updated",
                actor,
                admin,
                changed=changed,
                roles_before=roles_before,
                roles_after=roles_after,
                active_before=active_before,
                active_after=admin.is_active,
            )
        # Also when they were inactive already, so that repeating a deactivation whose families
        # could not be cleared out of Redis finishes the job.
        if is_active is False:
            await self._refresh_tokens.revoke_all(admin.id)
        return admin

    async def reset_password(
        self, db: AsyncSession, admin_id: uuid.UUID, new_password: str, *, actor: Actor
    ) -> Admin:
        """Sets a temporary password. The admin must change it at the next sign-in.

        Not for the acting admin's own account: change-password asks for the current password
        and limits wrong ones, and a reset would skip both.
        """
        if admin_id == actor.id:
            raise CANNOT_RESET_SELF
        admin = await self.get_admin(db, admin_id)
        self._check_password(new_password, admin.email)
        new_hash = await self._passwords.hash(new_password)
        # Every column is read again, `must_change_password` included: with the value from before
        # the admin's own first password change, setting it to True would look like no change and
        # be left out of the UPDATE.
        if await self._lock_for_change(db, actor, admin_id) is None:
            raise ADMIN_NOT_FOUND
        admin.password_hash = new_hash
        admin.must_change_password = True
        admin.session_version += 1
        await db.commit()
        audit("admin_password_reset", actor, admin)
        await self._refresh_tokens.revoke_all(admin.id)
        return admin

    def _check_password(self, password: str, email: str) -> None:
        try:
            check_password(password, email=email, min_length=self._settings.password_min_length)
        except PasswordPolicyError as error:
            raise ApiError(422, "weak_password", str(error)) from error

    async def _roles(self, db: AsyncSession, names: list[str]) -> list[Role]:
        unique = sorted(set(names))
        rows = list(await db.scalars(select(Role).where(Role.name.in_(unique))))
        unknown = set(unique) - {role.name for role in rows}
        if unknown:
            raise ApiError(422, "unknown_role", f"Unknown role: {', '.join(sorted(unknown))}")
        return rows

    async def _lock_for_change(
        self, db: AsyncSession, actor: Actor, target_id: uuid.UUID | None = None
    ) -> Admin | None:
        """Locks the rows a change depends on until its commit, checks that the actor is still
        a signed-in super_admin, and returns the target (None if it does not exist).

        Every super_admin is locked, so two requests cannot each leave "one other" and together
        leave none, and `session_version` always moves on from its latest value. The actor and
        the target are locked in the same statement, ordered by id: with one order for every
        change, two of them cannot wait for each other.
        """
        ids = {actor.id} if target_id is None else {actor.id, target_id}
        await db.execute(
            select(Admin.id)
            .where(Admin.id.in_(ids) | Admin.roles.any(Role.name == SUPER_ADMIN))
            .order_by(Admin.id)
            .with_for_update()
        )
        # The locks may have waited for another change: read the rows as they are now, over what
        # this session loaded before. In a statement of its own, since the one above sees roles
        # as they were when it started.
        rows = await db.scalars(
            select(Admin).where(Admin.id.in_(ids)).execution_options(populate_existing=True)
        )
        admins = {admin.id: admin for admin in rows}
        acting = admins.get(actor.id)
        if (
            acting is None
            or not acting.is_active
            or acting.session_version != actor.session_version
        ):
            await db.rollback()
            raise ACTOR_SIGNED_OUT
        if not _is_super_admin(acting):
            await db.rollback()
            raise ACTOR_NOT_SUPER_ADMIN
        return admins.get(target_id) if target_id is not None else None

    async def _active_super_admin_count(self, db: AsyncSession) -> int:
        count = await db.scalar(
            select(func.count())
            .select_from(Admin)
            .where(Admin.is_active.is_(True), Admin.roles.any(Role.name == SUPER_ADMIN))
        )
        return count or 0


def _role_names(roles: list[Role]) -> list[str]:
    return sorted(role.name for role in roles)


def audit(action: str, actor: Actor | None, target: Admin, **details: object) -> None:
    """One log line for a committed change: who, whom and what, by id and role name only.

    Never an email, a name or a password. Written after the commit and before the families are
    ended in Redis, which can raise although the change is made. No actor: the seed command.
    """
    audit_logger.info(
        "admin change",
        extra={
            "action": action,
            "actor_id": str(actor.id) if actor else None,
            "target_id": str(target.id),
            **details,
        },
    )


def _is_super_admin(admin: Admin) -> bool:
    return any(role.name == SUPER_ADMIN for role in admin.roles)
