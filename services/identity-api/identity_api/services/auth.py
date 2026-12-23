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
from shazlo_security.tokens import IssuedToken, TokenIssuer, TokenWindowClosedError
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from identity_api.core.errors import ApiError, fixed_error
from identity_api.core.settings import Settings
from identity_api.db.models import Admin

# The audience of tokens the shell holds for identity-api itself (ADR 0009).
SELF_AUDIENCE = "identity-api"
# The claim with the admin's `session_version` at issue time, in identity-api's own tokens only.
SESSION_VERSION_CLAIM = "session_version"

INVALID_CREDENTIALS = fixed_error(401, "invalid_credentials", "Invalid email or password")
INVALID_REFRESH_TOKEN = fixed_error(
    401, "invalid_refresh_token", "Invalid or expired refresh token"
)
INVALID_CURRENT_PASSWORD = fixed_error(
    400, "invalid_current_password", "The current password is wrong"
)
EXPIRED_ACCESS_TOKEN = fixed_error(
    401, "unauthorized", "Missing or invalid access token", headers={"WWW-Authenticate": "Bearer"}
)
# Another request (usually a second tab) used the same refresh token a moment ago. The session
# is intact and the browser already has that request's new cookie, so the client retries.
REFRESH_CONFLICT = fixed_error(
    409, "refresh_conflict", "The refresh token was just used by another request; retry"
)


@dataclass(frozen=True)
class AuthSession:
    admin: Admin
    access: IssuedToken
    refresh: RefreshSession


class AuthService:
    """Login, refresh, logout and change-password. Commits its own database changes."""

    def __init__(
        self,
        settings: Settings,
        passwords: PasswordService,
        issuer: TokenIssuer,
        refresh_tokens: RefreshTokenStore,
    ) -> None:
        self._settings = settings
        self._passwords = passwords
        self._issuer = issuer
        self._refresh_tokens = refresh_tokens

    async def login(self, db: AsyncSession, email: str, password: str) -> AuthSession:
        admin = await db.scalar(select(Admin).where(Admin.email == email.strip().lower()))
        verified_hash = admin.password_hash if admin else None
        check = await self._passwords.verify_login(verified_hash, password)
        # An unknown email, a wrong password and a deactivated admin all look the same.
        if admin is None or not check.ok or not admin.is_active:
            raise INVALID_CREDENTIALS
        # Read the session generation, then re-read the row (locked until the commit below). A
        # password change bumps the generation and commits while it holds the row lock; a reset
        # or deactivation commits before it bumps the generation. Either way the re-read sees
        # the change, or the generation read here is stale and `start_family` refuses it. With Redis
        # down after that commit neither happens; the family is then of an older
        # `session_version` than the row, and `refresh` refuses it.
        generation = await self._refresh_tokens.generation(admin.id)
        await db.refresh(
            admin, ["password_hash", "is_active", "session_version"], with_for_update=True
        )
        if admin.password_hash != verified_hash or not admin.is_active:
            await db.rollback()
            raise INVALID_CREDENTIALS
        if check.new_hash:
            admin.password_hash = check.new_hash
        admin.last_login_at = datetime.now(UTC)
        await db.commit()
        try:
            return await self._start_session(admin, generation)
        except StaleSessionError as error:
            raise INVALID_CREDENTIALS from error

    async def refresh(self, db: AsyncSession, token: str) -> AuthSession:
        try:
            rotation = await self._refresh_tokens.rotate(token)
        except RefreshConflictError as error:
            raise REFRESH_CONFLICT from error
        except InvalidRefreshTokenError as error:
            raise INVALID_REFRESH_TOKEN from error
        admin = await db.get(Admin, rotation.subject_id)
        # A family of another `session_version` was started before the admin's last password
        # change, reset or deactivation. The database says so whether or not Redis could be told
        # at the time (#383), and however this refresh raced the change (#377).
        if (
            admin is None
            or not admin.is_active
            or rotation.subject_version != admin.session_version
        ):
            await self._refresh_tokens.revoke_family(rotation.session.family_id)
            raise INVALID_REFRESH_TOKEN
        # A logout or a reuse detection may have ended the family since it rotated.
        if not await self._refresh_tokens.is_live(rotation.session.family_id):
            raise INVALID_REFRESH_TOKEN
        return AuthSession(admin, self._access_token(admin), rotation.session)

    async def family_of(self, token: str) -> str | None:
        return await self._refresh_tokens.family_id_of(token)

    async def logout(self, token: str) -> None:
        await self._refresh_tokens.revoke_by_token(token)

    async def change_password(
        self, db: AsyncSession, admin: Admin, current_password: str, new_password: str
    ) -> AuthSession:
        """Sets a new password, ends every refresh family and every access token issued before
        (by moving the admin's `session_version` on), and starts one new session."""
        verified_hash = admin.password_hash
        # The version `current_admin` checked the asking token against.
        token_version = admin.session_version
        check = await self._passwords.verify_login(verified_hash, current_password)
        if not check.ok:
            raise INVALID_CURRENT_PASSWORD
        try:
            check_password(
                new_password, email=admin.email, min_length=self._settings.password_min_length
            )
        except PasswordPolicyError as error:
            raise ApiError(422, "weak_password", str(error)) from error
        if new_password == current_password:
            raise ApiError(
                422, "weak_password", "The new password must differ from the current one"
            )
        new_hash = await self._passwords.hash(new_password)
        # Re-read the row (locked until the commit below), as login does. A super admin's reset
        # or a deactivation that committed since the row was loaded wins: without this, the
        # password checked against the old hash would overwrite the reset's temporary password
        # and clear its must_change_password. A moved `session_version` means the asking token
        # was ended meanwhile (a deactivation and reactivation leave the rest as it was).
        await db.refresh(
            admin, ["password_hash", "is_active", "session_version"], with_for_update=True
        )
        if (
            admin.password_hash != verified_hash
            or not admin.is_active
            or admin.session_version != token_version
        ):
            await db.rollback()
            raise INVALID_CREDENTIALS
        admin.password_hash = new_hash
        admin.must_change_password = False
        admin.session_version += 1
        # End the families before the commit, while the row is still locked: if Redis fails here,
        # nothing is committed, and the admin gets an error and tries again with the password
        # they have. A login that reads the new generation waits for the row lock and then sees
        # the new hash.
        generation = await self._refresh_tokens.revoke_all(admin.id)
        await db.commit()
        try:
            return await self._start_session(admin, generation)
        except StaleSessionError as error:
            # A concurrent password change or deactivation won; this one's session is void.
            raise INVALID_CREDENTIALS from error

    def exchange_token(self, admin: Admin, audience: str, not_after: datetime) -> IssuedToken:
        """A short-lived token for exactly one other service, if one of the admin's roles is
        allowed there. It carries only those allowed roles.

        identity-api itself is never an exchange audience: only login and refresh issue its
        tokens, so a stolen access token cannot renew itself without the refresh cookie.

        Roles are read from the database, not from the token that asked, so a change of roles
        applies at once to new exchanges. `not_after` is the asking token's `exp`; the new token
        never outlives it.
        """
        if audience == SELF_AUDIENCE:
            raise ApiError(
                400,
                "audience_not_exchangeable",
                "identity-api tokens come from login and refresh only",
            )
        allowed = self._settings.audience_roles.get(audience)
        if allowed is None:
            raise ApiError(400, "unknown_audience", "Unknown audience")
        roles = sorted({role.name for role in admin.roles} & set(allowed))
        if not roles:
            raise ApiError(403, "audience_not_allowed", "Your roles do not allow this audience")
        try:
            return self._issuer.issue(
                subject=admin.id,
                roles=roles,
                audience=audience,
                ttl_seconds=self._settings.exchanged_token_ttl_seconds,
                not_after=not_after,
            )
        except TokenWindowClosedError as error:
            raise EXPIRED_ACCESS_TOKEN from error

    async def _start_session(self, admin: Admin, generation: int) -> AuthSession:
        refresh = await self._refresh_tokens.start_family(
            admin.id, generation, subject_version=admin.session_version
        )
        return AuthSession(admin, self._access_token(admin), refresh)

    def _access_token(self, admin: Admin) -> IssuedToken:
        # Only identity-api's own tokens carry the session version: it is checked against the
        # database by `current_admin`, which other services do not have.
        return self._issuer.issue(
            subject=admin.id,
            roles=[role.name for role in admin.roles],
            audience=SELF_AUDIENCE,
            must_change_password=admin.must_change_password,
            extra_claims={SESSION_VERSION_CLAIM: admin.session_version},
        )
