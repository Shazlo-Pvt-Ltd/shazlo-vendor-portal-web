import uuid
from dataclasses import dataclass
from datetime import UTC, datetime

from shazlo_security.passwords import PasswordPolicyError, PasswordService, check_password
from shazlo_security.refresh_tokens import (
    InvalidRefreshTokenError,
    RefreshConflictError,
    RefreshSession,
    RefreshTokenStore,
    StaleSessionError,
)
from shazlo_security.tokens import IssuedToken
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from vendor_api.core.errors import ApiError
from vendor_api.core.settings import Settings
from vendor_api.db.models import (
    TokenPurpose,
    Vendor,
    VendorStatus,
    VendorUser,
    VendorUserRole,
    VendorUserStatus,
)
from vendor_api.services import auth_tokens
from vendor_api.services.tokens import VendorTokens

INVALID_CREDENTIALS = ApiError.kind(401, "invalid_credentials", "Invalid email or password")
VENDOR_NOT_ALLOWED = ApiError.kind(
    403, "vendor_not_allowed", "This vendor account cannot sign in. Contact support"
)
INVALID_REFRESH_TOKEN = ApiError.kind(
    401, "invalid_refresh_token", "Invalid or expired refresh token"
)
INVALID_CURRENT_PASSWORD = ApiError.kind(
    400, "invalid_current_password", "The current password is wrong"
)
# Another request (usually a second tab) used the same refresh token a moment ago. The session is
# intact and the browser already has that request's new cookie, so the client retries.
REFRESH_CONFLICT = ApiError.kind(
    409, "refresh_conflict", "The refresh token was just used by another request; retry"
)

# A `pending` vendor can sign in: it must be able to edit its profile and submit it. A `rejected`
# or `suspended` one cannot.
SIGN_IN_STATUSES = frozenset({VendorStatus.PENDING, VendorStatus.APPROVED})


def vendor_may_sign_in(vendor: Vendor) -> bool:
    return vendor.status in SIGN_IN_STATUSES


def user_may_sign_in(user: VendorUser) -> bool:
    return user.status == VendorUserStatus.ACTIVE and user.email_verified_at is not None


@dataclass(frozen=True)
class AuthSession:
    user: VendorUser
    vendor: Vendor
    access: IssuedToken
    refresh: RefreshSession


class VendorSessions:
    """Ends every session of a vendor's users: all the admin app needs from the session
    store (ADR 0011). It holds no signing key and issues nothing; the admin app must use the
    same Redis (`REDIS_URL`) as the seller app, or it ends nothing."""

    def __init__(self, refresh_tokens: RefreshTokenStore) -> None:
        self._refresh_tokens = refresh_tokens

    async def end_sessions_of_vendor(self, db: AsyncSession, vendor_id: uuid.UUID) -> int:
        """Ends every session of every user of a vendor, and returns how many users that was.

        Called when an admin changes a vendor's status (suspend, reject): refreshing is
        refused for those statuses anyway, but this also ends the sessions at once, so a
        vendor that is approved again does not get its old sessions back. Access tokens already
        issued expire on their own within 15 minutes, and `current_vendor_user` refuses a
        suspended vendor's tokens meanwhile.
        """
        user_ids = list(
            await db.scalars(select(VendorUser.id).where(VendorUser.vendor_id == vendor_id))
        )
        for user_id in user_ids:
            await self._refresh_tokens.revoke_all(user_id)
        return len(user_ids)


class AuthService:
    """Login, refresh, logout and change-password for vendor users. Commits its own changes.

    Sessions work like identity-api's (ADR 0009): a 15-minute access token and a rotating
    refresh token whose family ends on reuse. The store is `packages/py-security` with the
    `vendor:` prefix.
    """

    def __init__(
        self,
        settings: Settings,
        passwords: PasswordService,
        tokens: VendorTokens,
        refresh_tokens: RefreshTokenStore,
    ) -> None:
        self._settings = settings
        self._passwords = passwords
        self._tokens = tokens
        self._refresh_tokens = refresh_tokens

    async def login(self, db: AsyncSession, email: str, password: str) -> AuthSession:
        email = email.strip().lower()
        user = await db.scalar(
            select(VendorUser)
            .where(VendorUser.email == email)
            .execution_options(populate_existing=True)
        )
        stored_hash = user.password_hash if user else None
        check = await self._passwords.verify_login(stored_hash, password)
        # An unknown email, a wrong password, a user who has no password yet, a disabled user and
        # an unverified email all look the same, and all cost one password verification.
        # Unverified is not a separate 403: anyone can sign up with someone else's address and a
        # password of their choosing, and a 403 (new account) against a 401 (the address already
        # had one, so signup created nothing) would tell them which addresses are registered.
        if (
            user is None
            or not check.ok
            or user.status != VendorUserStatus.ACTIVE
            or user.email_verified_at is None
        ):
            raise INVALID_CREDENTIALS
        # Only someone who knows the password of a verified account learns anything below.
        vendor = await db.scalar(
            select(Vendor)
            .where(Vendor.id == user.vendor_id)
            .execution_options(populate_existing=True)
        )
        if vendor is None:  # the foreign key makes this impossible
            raise INVALID_CREDENTIALS
        if not vendor_may_sign_in(vendor):
            raise VENDOR_NOT_ALLOWED
        # Read the session generation, then re-read the row (locked until the commit below). A
        # password change or disabling commits before it ends the families, so either the
        # re-read sees it, or the generation read here is stale and `start_family` refuses it.
        # With Redis down after that commit neither happens; the family is then of an older
        # `session_version` than the row, and `refresh` refuses it.
        generation = await self._refresh_tokens.generation(user.id)
        await db.refresh(
            user,
            ["password_hash", "status", "email_verified_at", "session_version"],
            with_for_update={"key_share": True},
        )
        if user.password_hash != stored_hash or not user_may_sign_in(user):
            await db.rollback()
            raise INVALID_CREDENTIALS
        # The vendor's status too, read after the generation for the same reason: an admin who
        # rejects or suspends the vendor commits before ending its sessions (bumping the
        # generation), so either this sees the new status or `start_family` refuses the session.
        await db.refresh(vendor, ["status"])
        if not vendor_may_sign_in(vendor):
            await db.rollback()
            raise VENDOR_NOT_ALLOWED
        if check.new_hash:
            user.password_hash = check.new_hash
        user.last_login_at = datetime.now(UTC)
        await db.commit()
        try:
            return await self._start_session(user, vendor, generation)
        except StaleSessionError as error:
            raise INVALID_CREDENTIALS from error

    async def refresh(self, db: AsyncSession, token: str) -> AuthSession:
        try:
            rotation = await self._refresh_tokens.rotate(token)
        except RefreshConflictError as error:
            raise REFRESH_CONFLICT from error
        except InvalidRefreshTokenError as error:
            raise INVALID_REFRESH_TOKEN from error
        # Read fresh: the status may have changed since this request's session loaded anything.
        user = await db.scalar(
            select(VendorUser)
            .where(VendorUser.id == rotation.subject_id)
            .execution_options(populate_existing=True)
        )
        vendor = (
            await db.scalar(
                select(Vendor)
                .where(Vendor.id == user.vendor_id)
                .execution_options(populate_existing=True)
            )
            if user is not None
            else None
        )
        # A family of another `session_version` was started before the user was last disabled
        # or given a new password. The database says so whether or not Redis could be told.
        if (
            user is None
            or vendor is None
            or not user_may_sign_in(user)
            or not vendor_may_sign_in(vendor)
            or rotation.subject_version != user.session_version
        ):
            # A suspended vendor, a disabled user: the session ends here, not at expiry.
            await self._refresh_tokens.revoke_family(rotation.session.family_id)
            raise INVALID_REFRESH_TOKEN
        # Every session may have been ended since the token rotated, by something the rows just
        # read no longer show (the vendor approved again): no access token for such a family.
        if not await self._refresh_tokens.is_live(rotation.session.family_id):
            raise INVALID_REFRESH_TOKEN
        return AuthSession(user, vendor, self._access_token(user), rotation.session)

    async def family_of(self, token: str) -> str | None:
        return await self._refresh_tokens.family_id_of(token)

    async def logout(self, token: str) -> None:
        await self._refresh_tokens.revoke_by_token(token)

    async def check_current_password(self, user: VendorUser, password: str) -> None:
        """Raises `400 invalid_current_password` unless `password` is the user's own. For a
        signed-in user confirming a sensitive change (the payout, #381); the caller rate-limits
        it, as change-password does."""
        check = await self._passwords.verify_login(user.password_hash, password)
        if not check.ok:
            raise INVALID_CURRENT_PASSWORD

    async def change_password(
        self,
        db: AsyncSession,
        user: VendorUser,
        vendor: Vendor,
        current_password: str,
        new_password: str,
    ) -> AuthSession:
        """Sets a new password, ends every refresh family, every unused reset link and every access
        token issued before (by moving the user's `session_version` on), and starts one new
        session."""
        # The version `current_vendor_user` checked the asking token against.
        token_version = user.session_version
        # Locked until the commit: a reset, a disabling or another change that committed since
        # the request read the user is seen here, and none can come between this and the save.
        await db.refresh(
            user,
            ["password_hash", "status", "session_version"],
            with_for_update={"key_share": True},
        )
        # A moved `session_version` means the asking token was ended meanwhile.
        if not user_may_sign_in(user) or user.session_version != token_version:
            raise INVALID_CREDENTIALS
        check = await self._passwords.verify_login(user.password_hash, current_password)
        if not check.ok:
            raise INVALID_CURRENT_PASSWORD
        try:
            check_password(
                new_password, email=user.email, min_length=self._settings.password_min_length
            )
        except PasswordPolicyError as error:
            raise ApiError(422, "weak_password", str(error)) from error
        if new_password == current_password:
            raise ApiError(
                422, "weak_password", "The new password must differ from the current one"
            )
        user.password_hash = await self._passwords.hash(new_password)
        user.session_version += 1
        try:
            # A reset link asked for earlier, perhaps by someone else, must not undo this change.
            await auth_tokens.end_unused(
                db, user.id, [TokenPurpose.RESET_PASSWORD], datetime.now(UTC)
            )
            # Before the commit too: if Redis is down this fails and the change is rolled back,
            # instead of saving the new password with every old session still alive.
            await self._refresh_tokens.revoke_all(user.id)
            await db.commit()
        except Exception:
            await db.rollback()
            raise
        # And after it: a login that reads the new generation also sees the new hash.
        generation = await self._refresh_tokens.revoke_all(user.id)
        try:
            return await self._start_session(user, vendor, generation)
        except StaleSessionError as error:
            # A concurrent change or disabling won; this one's session is void.
            raise INVALID_CREDENTIALS from error

    async def end_sessions_of_user(self, user_id: uuid.UUID) -> None:
        """Ends every session of one user (call it when a user is disabled)."""
        await self._refresh_tokens.revoke_all(user_id)

    async def end_sessions_of_vendor(self, db: AsyncSession, vendor_id: uuid.UUID) -> int:
        """See `VendorSessions.end_sessions_of_vendor`."""
        return await VendorSessions(self._refresh_tokens).end_sessions_of_vendor(db, vendor_id)

    async def _start_session(
        self, user: VendorUser, vendor: Vendor, generation: int
    ) -> AuthSession:
        refresh = await self._refresh_tokens.start_family(
            user.id, generation, subject_version=user.session_version
        )
        return AuthSession(user, vendor, self._access_token(user), refresh)

    def _access_token(self, user: VendorUser) -> IssuedToken:
        return self._tokens.issue(
            user_id=user.id,
            vendor_id=user.vendor_id,
            role=VendorUserRole(user.role),
            session_version=user.session_version,
        )
