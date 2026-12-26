import uuid
from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta

from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm.exc import StaleDataError

from vendor_api.core.errors import ApiError
from vendor_api.core.settings import Settings
from vendor_api.db.models import (
    ActorType,
    StaffInvite,
    TokenPurpose,
    Vendor,
    VendorStatus,
    VendorStatusEvent,
    VendorUser,
    VendorUserRole,
    VendorUserStatus,
)
from vendor_api.db.scoped import get_owned_or_404, scoped_select
from vendor_api.services import auth_tokens
from vendor_api.services.email import EmailTemplate, OutgoingEmail
from vendor_api.services.one_time_tokens import hash_token, new_token

Clock = Callable[[], datetime]

USER_NOT_FOUND = ApiError.kind(404, "user_not_found", "User not found")
CANNOT_DISABLE_SELF = ApiError.kind(409, "cannot_disable_self", "You cannot disable yourself")
OWNER_CANNOT_BE_DISABLED = ApiError.kind(
    409, "owner_cannot_be_disabled", "The owner cannot be disabled: a vendor always keeps its owner"
)
NOT_INVITED = ApiError.kind(409, "not_invited", "This user has already set a password")


class TeamError(Exception):
    """A team operation cannot be done. The message is safe to print (the CLI shows it)."""


@dataclass(frozen=True)
class TeamMember:
    """A line of the owner's team list: a user, or a pending invite (always `staff`, `invited` or
    `disabled`, no last login). `is_invite` tells which; an invite has no sessions."""

    id: uuid.UUID
    email: str
    role: str
    status: str
    last_login_at: datetime | None
    created_at: datetime
    is_invite: bool

    @classmethod
    def of_user(cls, user: VendorUser) -> "TeamMember":
        return cls(
            user.id, user.email, user.role, user.status, user.last_login_at, user.created_at, False
        )

    @classmethod
    def of_invite(cls, invite: StaffInvite) -> "TeamMember":
        status = VendorUserStatus.DISABLED if invite.disabled_at else VendorUserStatus.INVITED
        return cls(
            invite.id, invite.email, VendorUserRole.STAFF, status, None, invite.created_at, True
        )


class TeamService:
    """A vendor's users and pending invites: invite staff, list, disable and enable, resend an
    invite. Also the invite of a vendor's owner, which the Phase 8 migration uses. Commits its
    own changes.

    Every user is looked up through the vendor id of the signed-in owner, so another vendor's
    user is a 404, never a 403 (it must not reveal that the id exists).
    """

    def __init__(self, settings: Settings, clock: Clock = lambda: datetime.now(UTC)) -> None:
        self._settings = settings
        self._clock = clock
        self._invite_ttl = timedelta(minutes=settings.invite_token_ttl_minutes)

    async def invite_staff(
        self, db: AsyncSession, vendor: Vendor, email: str
    ) -> OutgoingEmail | None:
        """Records a pending staff invite and returns the email to send, if there is one.

        The invite is a `staff_invites` row, never a `vendor_users` row, so it does not reserve
        the address: the invitee can still sign up or reset a password themselves, and the owner's
        list shows a pending invite the same way for any address. An address that is already used
        anywhere (any vendor, any role) is recorded just the same but gets no email, and cannot
        be accepted later (`CredentialService.set_password`): the owner cannot tell either way.
        Inviting the same address again renews the link instead of adding a second row. The
        address of one of this vendor's own users records nothing: the owner already sees it.
        """
        email = email.strip().lower()
        now = self._clock()
        token, token_hash = new_token()
        try:
            invite = await db.scalar(
                select(StaffInvite)
                .where(StaffInvite.vendor_id == vendor.id, StaffInvite.email == email)
                .execution_options(populate_existing=True)
            )
            # Read after the invite, so an accept that lands in between is seen here instead of
            # becoming a second, dead line beside the new user.
            own = await db.scalar(
                select(VendorUser.id).where(
                    VendorUser.vendor_id == vendor.id, VendorUser.email == email
                )
            )
            if own is not None:
                return None
            if invite is None:
                db.add(
                    StaffInvite(
                        vendor_id=vendor.id,
                        email=email,
                        token_hash=token_hash,
                        expires_at=now + self._invite_ttl,
                    )
                )
            else:
                invite.token_hash = token_hash
                invite.expires_at = now + self._invite_ttl
                invite.disabled_at = None
            in_use = await email_in_use(db, email)
            await db.commit()
        except (IntegrityError, StaleDataError):
            await db.rollback()
            return None  # a concurrent invite, or an accept, of the same address won
        except Exception:
            await db.rollback()
            raise
        if in_use:
            return None
        return self._invite_email(vendor, email, token)

    async def list_users(self, db: AsyncSession, vendor_id: uuid.UUID) -> list[TeamMember]:
        """The vendor's users and its pending invites, oldest first. A vendor has few, so there
        is no paging. A pending invite is listed as `invited` whether or not its address is
        registered somewhere."""
        users = await db.scalars(
            scoped_select(VendorUser, vendor_id).execution_options(populate_existing=True)
        )
        invites = await db.scalars(
            select(StaffInvite)
            .where(StaffInvite.vendor_id == vendor_id)
            .execution_options(populate_existing=True)
        )
        members = [TeamMember.of_user(user) for user in users]
        members += [TeamMember.of_invite(invite) for invite in invites]
        return sorted(members, key=lambda member: (member.created_at, str(member.id)))

    async def set_disabled(
        self,
        db: AsyncSession,
        vendor_id: uuid.UUID,
        actor_id: uuid.UUID,
        user_id: uuid.UUID,
        *,
        disabled: bool,
    ) -> TeamMember:
        """Disables or enables a staff user or a pending invite.

        Disabling also ends the user's unused invite and reset links, so a disabled user cannot
        come back through an old email, and their sessions (`session_version`; the caller also
        clears them out of Redis). Enabling restores
        `active`, or `invited` for a user who never set a password (they need a new invite). A
        pending invite is the same: disabling kills its link, enabling makes it `invited` again
        and a resend sends a new link.
        """
        invite = await self._invite_of_vendor(db, vendor_id, user_id)
        if invite is not None:
            return await self._set_invite_disabled(db, invite, disabled)
        # Locked until the commit, so `session_version` moves on from its latest value and a
        # login that is under way waits, then sees the change.
        user = await self._user_of_vendor(db, vendor_id, user_id, lock=True)
        if user.id == actor_id:
            raise CANNOT_DISABLE_SELF
        if user.role == VendorUserRole.OWNER:
            raise OWNER_CANNOT_BE_DISABLED
        now = self._clock()
        try:
            if disabled:
                user.status = VendorUserStatus.DISABLED
                user.session_version += 1  # their sessions are over, whatever Redis does
                await auth_tokens.end_unused(
                    db, user.id, [TokenPurpose.INVITE, TokenPurpose.RESET_PASSWORD], now
                )
            elif user.status == VendorUserStatus.DISABLED:
                # Again here, for a user disabled before `session_version` existed.
                user.session_version += 1
                user.status = (
                    VendorUserStatus.ACTIVE
                    if user.password_hash is not None
                    else VendorUserStatus.INVITED
                )
            await db.commit()
        except Exception:
            await db.rollback()
            raise
        return TeamMember.of_user(user)

    async def invited_address(
        self, db: AsyncSession, vendor_id: uuid.UUID, user_id: uuid.UUID
    ) -> str:
        """The address of a pending invite or a user of this vendor (what a resend is limited
        by). Another vendor's id is the same 404 as an unknown one."""
        invite = await self._invite_of_vendor(db, vendor_id, user_id)
        if invite is not None:
            return invite.email
        return (await self._user_of_vendor(db, vendor_id, user_id)).email

    async def resend_invite(
        self, db: AsyncSession, vendor: Vendor, user_id: uuid.UUID
    ) -> OutgoingEmail | None:
        """A new invite for a pending invite or a user who has not set a password yet; it ends
        the older links. None (and no email) for an address that is registered elsewhere."""
        invite = await self._invite_of_vendor(db, vendor.id, user_id)
        if invite is not None:
            if invite.disabled_at is not None:
                raise NOT_INVITED
            return await self._renew_invite(db, vendor, invite)
        user = await self._user_of_vendor(db, vendor.id, user_id, lock=True)
        if user.status != VendorUserStatus.INVITED:
            raise NOT_INVITED
        return await self._reinvite(db, vendor, user)

    async def invite_owner(
        self,
        db: AsyncSession,
        vendor: Vendor,
        email: str | None = None,
        status: VendorStatus | None = None,
    ) -> OutgoingEmail:
        """Creates or re-invites a vendor's owner, for vendors that were migrated without a
        password (Phase 8). The email defaults to the vendor's. An owner who has already set a
        password is left alone (raises `TeamError`).

        `status` sets the vendor's status (with an audit event by the system); without it the
        vendor keeps the one it has.
        """
        email = (email or vendor.email).strip().lower()
        owner = await db.scalar(
            select(VendorUser)
            .where(VendorUser.vendor_id == vendor.id, VendorUser.role == VendorUserRole.OWNER)
            .with_for_update()  # not key_share: the address, a key, may be corrected below
            .execution_options(populate_existing=True)
        )
        if owner is not None and owner.status != VendorUserStatus.INVITED:
            raise TeamError(f"the owner of {vendor.slug} is {owner.status}: nothing to invite")
        if owner is None or owner.email != email:
            taken = await db.scalar(select(VendorUser.id).where(VendorUser.email == email))
            if taken is not None:
                raise TeamError(f"{email} already belongs to another user")
            # Another vendor's contact address too (as `email_in_use` checks for invites); this
            # vendor's own contact address is the usual choice and is fine.
            other_vendor = await db.scalar(
                select(Vendor.id).where(Vendor.email == email, Vendor.id != vendor.id)
            )
            if other_vendor is not None:
                raise TeamError(f"{email} is another vendor's contact address")
        now = self._clock()
        try:
            if status is not None and vendor.status != status:
                db.add(
                    VendorStatusEvent(
                        vendor_id=vendor.id,
                        from_status=vendor.status,
                        to_status=status,
                        actor_type=ActorType.SYSTEM,
                        reason="owner invited by the migration",
                    )
                )
                vendor.status = status
                vendor.status_changed_at = now
                vendor.status_reason = "owner invited by the migration"
            if owner is None:
                owner = VendorUser(
                    vendor_id=vendor.id,
                    email=email,
                    role=VendorUserRole.OWNER,
                    status=VendorUserStatus.INVITED,
                )
                db.add(owner)
                await db.flush()
            elif owner.email != email:
                owner.email = email  # still invited: the address may be corrected
            await auth_tokens.end_unused(db, owner.id, [TokenPurpose.INVITE], now)
            token = auth_tokens.issue_token(
                db, owner.id, TokenPurpose.INVITE, now, self._invite_ttl
            )
            await db.commit()
        except IntegrityError as error:
            await db.rollback()
            raise TeamError(f"could not invite {email}: it is already in use") from error
        except Exception:
            await db.rollback()
            raise
        return self._invite_email(vendor, email, token)

    async def invite_owner_of(
        self,
        db: AsyncSession,
        vendor_ref: str,
        email: str | None = None,
        status: VendorStatus | None = None,
    ) -> OutgoingEmail:
        """`invite_owner` for a vendor named by its slug or its id (what the CLI is given)."""
        try:
            condition = Vendor.id == uuid.UUID(vendor_ref)
        except ValueError:
            condition = Vendor.slug == vendor_ref.strip().lower()
        vendor = await db.scalar(
            select(Vendor).where(condition).execution_options(populate_existing=True)
        )
        if vendor is None:
            raise TeamError(f"no vendor with the slug or id {vendor_ref!r}")
        return await self.invite_owner(db, vendor, email, status)

    async def _reinvite(self, db: AsyncSession, vendor: Vendor, user: VendorUser) -> OutgoingEmail:
        now = self._clock()
        try:
            await auth_tokens.end_unused(db, user.id, [TokenPurpose.INVITE], now)
            token = auth_tokens.issue_token(db, user.id, TokenPurpose.INVITE, now, self._invite_ttl)
            await db.commit()
        except Exception:
            await db.rollback()
            raise
        return self._invite_email(vendor, user.email, token)

    async def _renew_invite(
        self, db: AsyncSession, vendor: Vendor, invite: StaffInvite
    ) -> OutgoingEmail | None:
        now = self._clock()
        token, token_hash = new_token()
        email = invite.email
        try:
            invite.token_hash = token_hash
            invite.expires_at = now + self._invite_ttl
            in_use = await email_in_use(db, email)
            await db.commit()
        except StaleDataError as error:
            await db.rollback()
            raise USER_NOT_FOUND from error  # accepted meanwhile: the invite is gone
        except Exception:
            await db.rollback()
            raise
        return None if in_use else self._invite_email(vendor, email, token)

    async def _set_invite_disabled(
        self, db: AsyncSession, invite: StaffInvite, disabled: bool
    ) -> TeamMember:
        try:
            if disabled and invite.disabled_at is None:
                invite.disabled_at = self._clock()
                invite.token_hash = hash_token(new_token()[0])  # the old link is dead
            elif not disabled:
                invite.disabled_at = None
            await db.commit()
        except StaleDataError as error:
            await db.rollback()
            raise USER_NOT_FOUND from error  # accepted meanwhile: the invite is gone
        except Exception:
            await db.rollback()
            raise
        return TeamMember.of_invite(invite)

    async def _invite_of_vendor(
        self, db: AsyncSession, vendor_id: uuid.UUID, invite_id: uuid.UUID
    ) -> StaffInvite | None:
        return await db.scalar(
            select(StaffInvite)
            .where(StaffInvite.id == invite_id, StaffInvite.vendor_id == vendor_id)
            .execution_options(populate_existing=True)
        )

    def _invite_email(self, vendor: Vendor, email: str, token: str) -> OutgoingEmail:
        return OutgoingEmail(
            email,
            EmailTemplate.STAFF_INVITE,
            {
                "token": token,
                "expires_in_minutes": self._settings.invite_token_ttl_minutes,
                "vendor_name": vendor.name,
            },
        )

    async def _user_of_vendor(
        self, db: AsyncSession, vendor_id: uuid.UUID, user_id: uuid.UUID, *, lock: bool = False
    ) -> VendorUser:
        user = await get_owned_or_404(db, VendorUser, user_id, vendor_id, USER_NOT_FOUND)
        if lock:
            await db.refresh(user, with_for_update={"key_share": True})
        return user


async def email_in_use(db: AsyncSession, email: str) -> bool:
    """Whether the address belongs to any user or any vendor, of any vendor."""
    if await db.scalar(select(VendorUser.id).where(VendorUser.email == email)) is not None:
        return True
    return await db.scalar(select(Vendor.id).where(Vendor.email == email)) is not None


__all__ = ["TeamError", "TeamMember", "TeamService", "email_in_use"]
