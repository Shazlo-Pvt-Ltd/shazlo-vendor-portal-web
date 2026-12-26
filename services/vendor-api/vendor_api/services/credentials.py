import logging
import uuid
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime, timedelta

from shazlo_security.passwords import PasswordPolicyError, PasswordService, check_password
from sqlalchemy import delete, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from vendor_api.core.errors import ApiError
from vendor_api.core.settings import Settings
from vendor_api.db.models import (
    StaffInvite,
    TokenPurpose,
    VendorUser,
    VendorUserRole,
    VendorUserStatus,
)
from vendor_api.services import auth_tokens
from vendor_api.services.email import EmailTemplate, OutgoingEmail
from vendor_api.services.one_time_tokens import hash_token
from vendor_api.services.signup import INVALID_TOKEN
from vendor_api.services.store_details import StoreDetailsService
from vendor_api.services.team import email_in_use

logger = logging.getLogger(__name__)

Clock = Callable[[], datetime]


class CredentialService:
    """Forgot password and set password (an invite or a reset). Commits its own changes.

    Both flows end in `set_password`: someone holds a one-time token from an email and chooses a
    password. The token proved they own the address, so it also verifies the email.
    """

    def __init__(
        self,
        settings: Settings,
        passwords: PasswordService,
        store_details: StoreDetailsService,
        clock: Clock = lambda: datetime.now(UTC),
    ) -> None:
        self._settings = settings
        self._passwords = passwords
        self._store_details = store_details
        self._clock = clock
        self._reset_ttl = timedelta(minutes=settings.reset_token_ttl_minutes)

    async def forgot_password(self, db: AsyncSession, email: str) -> OutgoingEmail | None:
        """A reset link, only for an existing, active user (an invited one uses their invite, a
        disabled one cannot sign in). Anyone else gets nothing and the caller cannot tell."""
        email = email.strip().lower()
        user = await db.scalar(
            select(VendorUser)
            .where(VendorUser.email == email, VendorUser.status == VendorUserStatus.ACTIVE)
            .with_for_update(key_share=True)
        )
        if user is None:
            return None
        now = self._clock()
        try:
            # A newer reset ends the older ones.
            await auth_tokens.end_unused(db, user.id, [TokenPurpose.RESET_PASSWORD], now)
            token = auth_tokens.issue_token(
                db, user.id, TokenPurpose.RESET_PASSWORD, now, self._reset_ttl
            )
            await db.commit()
        except Exception:
            await db.rollback()
            raise
        return OutgoingEmail(
            email,
            EmailTemplate.PASSWORD_RESET,
            {"token": token, "expires_in_minutes": self._settings.reset_token_ttl_minutes},
        )

    async def set_password(
        self,
        db: AsyncSession,
        token: str,
        password: str,
        *,
        before_commit: Callable[[uuid.UUID], Awaitable[None]],
    ) -> uuid.UUID:
        """Accepts an invite or a reset token with the new password and returns the user's id.

        `before_commit(user_id)` must end the user's sessions (`AuthService.end_sessions_of_user`).
        It runs inside the transaction: if it fails (Redis down), the new password is rolled back
        rather than saved with the old sessions, perhaps an attacker's, still alive. The caller
        ends them once more after the commit, for a login that read the old hash meanwhile.

        An unknown, used or expired token, and a token of a user who may not use it (a disabled
        user, a reset for a user who is still invited), are one generic error. The password is
        checked before the token is spent, so a weak one can be corrected with the same link.

        A reset by an owner whose email was never verified also clears the store details: they
        were typed at sign-up by someone who had not proven the address is theirs, and a payout
        among them would send the owner's money elsewhere. The owner enters them again.
        """
        now = self._clock()
        row = await auth_tokens.find_usable(
            db, token, [TokenPurpose.INVITE, TokenPurpose.RESET_PASSWORD], now
        )
        if row is None:
            invite = await db.scalar(
                select(StaffInvite)
                .where(
                    StaffInvite.token_hash == hash_token(token),
                    StaffInvite.expires_at > now,
                    StaffInvite.disabled_at.is_(None),
                )
                .execution_options(populate_existing=True)
            )
            if invite is not None:
                return await self._accept_staff_invite(db, invite, password, before_commit)
        user = (
            await db.scalar(
                select(VendorUser)
                .where(VendorUser.id == row.vendor_user_id)
                .execution_options(populate_existing=True)
            )
            if row is not None
            else None
        )
        if row is None or user is None or not _may_use(row.purpose, user):
            await db.rollback()
            raise INVALID_TOKEN
        try:
            check_password(
                password, email=user.email, min_length=self._settings.password_min_length
            )
        except PasswordPolicyError as error:
            raise ApiError(422, "weak_password", str(error)) from error
        password_hash = await self._passwords.hash(password)

        purpose, token_id, user_id = row.purpose, row.id, user.id
        try:
            # Read again, locked: a disabling or a verification may have come in meanwhile.
            locked = await auth_tokens.lock_user(db, user_id)
            if locked is None or not _may_use(purpose, locked):
                raise INVALID_TOKEN
            if not await auth_tokens.spend(db, token_id, now):
                raise INVALID_TOKEN  # another request used it between the check and now
            # Any other link for this user (an old reset, an unused invite) dies with this one.
            await auth_tokens.end_unused(
                db, user_id, [TokenPurpose.INVITE, TokenPurpose.RESET_PASSWORD], now
            )
            if (
                purpose == TokenPurpose.RESET_PASSWORD
                and locked.role == VendorUserRole.OWNER
                and locked.email_verified_at is None
            ):
                await self._store_details.clear_unproven(db, locked.vendor_id, user_id)
            locked.password_hash = password_hash
            # Ends the sessions started with the old password, even if Redis is not told.
            locked.session_version += 1
            locked.status = VendorUserStatus.ACTIVE
            # The link proved the address, so it counts as verified.
            locked.email_verified_at = locked.email_verified_at or now
            await db.flush()
            await before_commit(user_id)
            await db.commit()
        except Exception:
            await db.rollback()
            raise
        return user_id

    async def _accept_staff_invite(
        self,
        db: AsyncSession,
        invite: StaffInvite,
        password: str,
        before_commit: Callable[[uuid.UUID], Awaitable[None]],
    ) -> uuid.UUID:
        """Accepting a staff invite is when the user is created (#378). The invite is deleted in
        the same transaction, so the link works once. An address that has been registered since
        (by anyone) is the generic invalid-token error, the same as an expired link. So is a
        link the owner disabled or renewed while the password was being hashed."""
        now = self._clock()
        invite_id, vendor_id, email = invite.id, invite.vendor_id, invite.email
        token_hash = invite.token_hash
        if await email_in_use(db, email):
            await db.rollback()
            raise INVALID_TOKEN
        try:
            check_password(password, email=email, min_length=self._settings.password_min_length)
        except PasswordPolicyError as error:
            raise ApiError(422, "weak_password", str(error)) from error
        password_hash = await self._passwords.hash(password)
        try:
            # The link must still be the live one: disabling and renewing replace the hash.
            spent = await db.scalar(
                delete(StaffInvite)
                .where(
                    StaffInvite.id == invite_id,
                    StaffInvite.token_hash == token_hash,
                    StaffInvite.expires_at > now,
                    StaffInvite.disabled_at.is_(None),
                )
                .returning(StaffInvite.id)
            )
            if spent is None:
                raise INVALID_TOKEN  # used, disabled or renewed between the check and now
            user = VendorUser(
                vendor_id=vendor_id,
                email=email,
                role=VendorUserRole.STAFF,
                status=VendorUserStatus.ACTIVE,
                password_hash=password_hash,
                email_verified_at=now,  # the link proved the address
            )
            db.add(user)
            await db.flush()
            await before_commit(user.id)
            await db.commit()
        except IntegrityError as error:
            await db.rollback()  # the address was registered in the meantime
            raise INVALID_TOKEN from error
        except Exception:
            await db.rollback()
            raise
        return user.id


def _may_use(purpose: str, user: VendorUser) -> bool:
    """An invite is for a user who has not set a password yet; a reset for one who has."""
    if purpose == TokenPurpose.INVITE:
        return user.status == VendorUserStatus.INVITED
    return user.status == VendorUserStatus.ACTIVE
