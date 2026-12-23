from collections.abc import Awaitable, Callable
from typing import Annotated, cast

from fastapi import Depends, Request
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from shazlo_auth import AccessClaims, InvalidTokenError, TokenVerifier
from shazlo_auth.fastapi import AuthenticatedAdmin
from shazlo_auth.fastapi import require_role as shared_require_role
from shazlo_security.client_ip import Network, client_ip, rate_limit_subject
from shazlo_security.rate_limit import RateLimitGuard
from sqlalchemy.ext.asyncio import AsyncSession

from identity_api.core.errors import fixed_error
from identity_api.core.settings import Settings
from identity_api.db.models import Admin
from identity_api.db.session import get_session
from identity_api.services.auth import SESSION_VERSION_CLAIM, AuthService

_bearer = HTTPBearer(auto_error=False)

UNAUTHORIZED = fixed_error(
    401, "unauthorized", "Missing or invalid access token", headers={"WWW-Authenticate": "Bearer"}
)
PASSWORD_CHANGE_REQUIRED = fixed_error(
    403, "password_change_required", "Change your password before using the API"
)


def get_auth_service(request: Request) -> AuthService:
    return cast(AuthService, request.app.state.auth)


def get_rate_limits(request: Request) -> RateLimitGuard:
    return cast(RateLimitGuard, request.app.state.rate_limits)


def get_client_ip(request: Request) -> str:
    peer = request.client.host if request.client else None
    return client_ip(
        peer,
        request.headers.getlist("x-forwarded-for"),
        cast(list[Network], request.app.state.trusted_proxies),
    )


def get_rate_limit_ip(request: Request) -> str:
    """The client IP as the per-IP rate limits count it (IPv6 grouped per network)."""
    settings = cast(Settings, request.app.state.settings)
    return rate_limit_subject(get_client_ip(request), settings.rate_limit_ipv6_prefix)


async def current_access_claims(
    request: Request,
    credentials: Annotated[HTTPAuthorizationCredentials | None, Depends(_bearer)],
) -> AccessClaims:
    """The verified claims of the request's identity-api access token.

    FastAPI runs this once per request, so an endpoint can ask for it next to `current_admin`.
    """
    if credentials is None:
        raise UNAUTHORIZED
    verifier = cast(TokenVerifier, request.app.state.token_verifier)
    try:
        return await verifier.verify(credentials.credentials)
    except InvalidTokenError as error:
        raise UNAUTHORIZED from error


def token_session_version(claims: AccessClaims) -> int | None:
    """The `session_version` a token was issued under, or None if the claim is malformed.

    A token without the claim was issued before identity-api added it, and counts as version 0
    (every admin's version when the column was added), so it lasts until the admin's first
    password change, reset or deactivation, or until it expires. Only a plain integer counts:
    `true`, `0.0` and `"0"` are refused, although Python would compare them equal to 0.
    """
    if SESSION_VERSION_CLAIM not in claims.extra:
        return 0
    value = claims.extra[SESSION_VERSION_CLAIM]
    if isinstance(value, bool) or not isinstance(value, int):
        return None
    return value


def _admin_dependency(*, allow_password_change: bool) -> Callable[..., Awaitable[Admin]]:
    async def dependency(
        claims: Annotated[AccessClaims, Depends(current_access_claims)],
        db: Annotated[AsyncSession, Depends(get_session)],
    ) -> Admin:
        admin = await db.get(Admin, claims.subject)
        if admin is None or not admin.is_active:
            raise UNAUTHORIZED
        # Issued before the admin's last password change, reset or deactivation: not a session
        # any more (#377). Checked before the password-change block, so such a token gets 401
        # everywhere, change-password included.
        if token_session_version(claims) != admin.session_version:
            raise UNAUTHORIZED
        # Both the token and the database say so: a stale token cannot skip the change.
        if (claims.must_change_password or admin.must_change_password) and not (
            allow_password_change
        ):
            raise PASSWORD_CHANGE_REQUIRED
        return admin

    return dependency


# The admin behind the access token. Blocked until the first password change is done.
current_admin = _admin_dependency(allow_password_change=False)
# Same, but also accepts an admin who still has to change their password (change-password only).
current_admin_pending_password = _admin_dependency(allow_password_change=True)


async def _admin_with_current_roles(
    admin: Annotated[Admin, Depends(current_admin)],
) -> AuthenticatedAdmin:
    """The admin with the roles in the database, not the ones in the token, so that a role
    change applies to this API at once instead of when the token expires."""
    return AuthenticatedAdmin(admin.id, frozenset(role.name for role in admin.roles))


def require_role(*roles: str) -> Callable[..., Awaitable[AuthenticatedAdmin]]:
    """The shared `require_role` (`super_admin` always passes), fed with database roles."""
    return shared_require_role(*roles, source=_admin_with_current_roles)
