import uuid
from dataclasses import dataclass
from datetime import datetime

from shazlo_auth import InvalidTokenError, StaticKeySource, TokenVerifier
from shazlo_security.keys import KeyRing
from shazlo_security.tokens import IssuedToken, TokenIssuer

from vendor_api.db.models import VendorUserRole

# The one audience of vendor-api's own tokens. Admin tokens exchanged at identity-api for
# vendor-api carry the same audience: what keeps the two apart is the issuer (Settings refuses
# JWT_ISSUER == IDENTITY_ISSUER) and the signing keys (vendor tokens are checked only against
# vendor-api's own keys, admin tokens only against identity-api's JWKS) (ADR 0009).
VENDOR_AUDIENCE = "vendor-api"
VENDOR_ID_CLAIM = "vendor_id"
# The user's `session_version` at issue time.
SESSION_VERSION_CLAIM = "session_version"


@dataclass(frozen=True)
class VendorClaims:
    user_id: uuid.UUID
    vendor_id: uuid.UUID
    role: VendorUserRole
    jti: str
    expires_at: datetime
    session_version: int


class VendorTokens:
    """Issues and verifies vendor-api's own access tokens.

    A token carries the vendor user (`sub`), their vendor (`vendor_id`), one role (`owner` or
    `staff`) and the user's `session_version`, so it ends with the user's sessions. No email or
    name goes into it: login and `GET /v1/me` return those. The signing and verifying code is
    `packages/py-security` and `packages/py-auth`; this class only fixes vendor-api's audience,
    claims and roles.
    """

    def __init__(self, issuer: TokenIssuer, keyring: KeyRing, *, issuer_url: str) -> None:
        self._issuer = issuer
        self._verifier = TokenVerifier(
            # The keys are held in-process, so there is no JWKS fetch for our own tokens.
            StaticKeySource(keyring.public_keys),
            issuer=issuer_url,
            audience=VENDOR_AUDIENCE,
            required_extra_claims=[VENDOR_ID_CLAIM],
        )

    def issue(
        self,
        *,
        user_id: uuid.UUID,
        vendor_id: uuid.UUID,
        role: VendorUserRole,
        session_version: int = 0,
    ) -> IssuedToken:
        return self._issuer.issue(
            subject=user_id,
            roles=[VendorUserRole(role).value],
            audience=VENDOR_AUDIENCE,
            extra_claims={VENDOR_ID_CLAIM: str(vendor_id), SESSION_VERSION_CLAIM: session_version},
        )

    async def verify(self, token: str) -> VendorClaims:
        """Raises InvalidTokenError for anything that is not a valid vendor-api token."""
        claims = await self._verifier.verify(token)
        try:
            vendor_id = uuid.UUID(str(claims.extra[VENDOR_ID_CLAIM]))
            (role_name,) = claims.roles
            role = VendorUserRole(role_name)
        except (ValueError, TypeError) as error:
            raise InvalidTokenError(
                "vendor_id must be a UUID and roles exactly one vendor role"
            ) from error
        if claims.expires_at is None:  # the verifier always sets it
            raise InvalidTokenError("exp is required")
        # A token without the claim was issued before vendor-api added it, and counts as version 0
        # (every user's when the column was added), so the deploy signs nobody out: a token that
        # is refused for it is simply refreshed. Only a plain integer counts: `true`, `0.0` and
        # `"0"` are refused, although Python would compare the first two equal to a number.
        version = claims.extra.get(SESSION_VERSION_CLAIM, 0)
        if isinstance(version, bool) or not isinstance(version, int):
            raise InvalidTokenError("session_version must be an integer")
        return VendorClaims(claims.subject, vendor_id, role, claims.jti, claims.expires_at, version)
