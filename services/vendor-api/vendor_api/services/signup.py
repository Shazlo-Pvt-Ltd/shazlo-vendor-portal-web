import logging
import uuid
from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta

from shazlo_security.passwords import PasswordPolicyError, PasswordService, check_password
from sqlalchemy import func, or_, select
from sqlalchemy.exc import DBAPIError, IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from vendor_api.core.errors import ApiError
from vendor_api.core.settings import Settings
from vendor_api.db.models import (
    ActorType,
    TokenPurpose,
    Vendor,
    VendorStatus,
    VendorStatusEvent,
    VendorUser,
    VendorUserRole,
    VendorUserStatus,
)
from vendor_api.services import auth_tokens
from vendor_api.services.commission import CommissionService, propose
from vendor_api.services.email import EmailTemplate, OutgoingEmail
from vendor_api.services.slugs import next_slug, slugify
from vendor_api.services.store_details import Section, SectionBody, StoreDetailsService

logger = logging.getLogger(__name__)

Clock = Callable[[], datetime]

INVALID_TOKEN = ApiError.kind(400, "invalid_token", "This link is invalid or has expired")
# One answer whether the link or the password is wrong.
NOT_VERIFIED = ApiError.kind(
    400, "invalid_token", "The password is wrong, or this link is invalid or has expired"
)
# More than this many slug collisions in a row means something else is wrong.
MAX_SLUG_ATTEMPTS = 5


@dataclass(frozen=True)
class SignupData:
    brand_name: str
    contact_name: str
    email: str
    phone: str
    product_type: str | None
    website_or_instagram: str | None
    price_min_paise: int | None
    price_max_paise: int | None
    password: str
    # The store-details sections to save, already checked (`store_details.signup_sections`).
    sections: list[tuple[Section, SectionBody]]
    proposed_commission_bps: int | None


class SignupService:
    """Vendor signup and email verification. Commits its own changes.

    Every method that takes an email answers the same whether or not the account exists: it
    returns the email to send (or nothing), and the route turns both into one response.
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
        self._commissions = CommissionService()
        self._clock = clock
        self._token_ttl = timedelta(minutes=settings.email_verification_ttl_minutes)

    async def signup(self, db: AsyncSession, data: SignupData) -> OutgoingEmail | None:
        """Creates the vendor (`pending`), its status event and its owner (`active`, email not
        verified yet) in one transaction, and returns the verification email.

        An email that is already registered creates nothing and returns the "you already have
        an account" email instead. The password is hashed first in both cases; the route hides
        what is left of the difference in time (`signup_min_response_ms`).
        """
        email = data.email.strip().lower()
        try:
            check_password(
                data.password, email=email, min_length=self._settings.password_min_length
            )
        except PasswordPolicyError as error:
            raise ApiError(422, "weak_password", str(error)) from error
        password_hash = await self._passwords.hash(data.password)

        if await self._email_taken(db, email):
            return OutgoingEmail(email, EmailTemplate.ACCOUNT_EXISTS)

        for _ in range(MAX_SLUG_ATTEMPTS):
            slug = await self._free_slug(db, slugify(data.brand_name))
            try:
                return await self._create(db, data, email, slug, password_hash)
            except IntegrityError as error:
                await db.rollback()
                constraint = str(error.orig)
                if "uq_vendors_slug" in constraint:
                    continue  # someone took the slug meanwhile: pick the next one
                if "uq_vendor_users_email" in constraint or "uq_vendors_email" in constraint:
                    # Two signups with the same email raced and the other one won.
                    return OutgoingEmail(email, EmailTemplate.ACCOUNT_EXISTS)
                raise
            except DBAPIError as error:
                # Backstop: input the request schema let through but the database refused. A 500
                # here would happen only for unregistered emails and give them away, so answer
                # like any other signup (202) and send nothing.
                await db.rollback()
                logger.error(
                    "signup refused by the database", extra={"error": type(error.orig).__name__}
                )
                return None
            except Exception:
                await db.rollback()
                raise
        raise RuntimeError("could not find a free slug")

    async def verification_subject(self, db: AsyncSession, token: str) -> str:
        """What the tries with a token are counted against: the user a working one is for (so a
        new link does not start a new count), or the token itself."""
        row = await auth_tokens.find_usable(db, token, [TokenPurpose.VERIFY_EMAIL], self._clock())
        return token if row is None else str(row.vendor_user_id)

    async def verify_email(self, db: AsyncSession, token: str, password: str) -> None:
        """Marks the email as verified, for someone who holds the emailed token **and** knows the
        password chosen at sign-up. Anyone can sign up with someone else's address, so the owner
        of the address must not be able to activate a stranger's account by opening the link.

        A token works once; a wrong password does not spend it. An unknown, used or expired token
        and a wrong password all raise the same error and cost one password verification.
        """
        now = self._clock()
        row = await auth_tokens.find_usable(db, token, [TokenPurpose.VERIFY_EMAIL], now)
        checked_hash = (
            await db.scalar(
                select(VendorUser.password_hash).where(VendorUser.id == row.vendor_user_id)
            )
            if row is not None
            else None
        )
        check = await self._passwords.verify_login(checked_hash, password)
        if row is None or not check.ok:
            await db.rollback()
            raise NOT_VERIFIED
        try:
            # The user first, then the tokens: the order every flow locks them in.
            user = await auth_tokens.lock_user(db, row.vendor_user_id)
            if (
                user is None
                or user.status != VendorUserStatus.ACTIVE
                or user.password_hash != checked_hash  # a reset came in between
                or not await auth_tokens.spend(db, row.id, now)
            ):
                raise NOT_VERIFIED
            if user.email_verified_at is None:
                user.email_verified_at = now
            await db.commit()
        except Exception:
            await db.rollback()
            raise

    async def resend_verification(self, db: AsyncSession, email: str) -> OutgoingEmail | None:
        """A new verification email, only for an existing, active, unverified user. A newer
        token ends the older ones. Anyone else gets nothing, and the caller cannot tell."""
        email = email.strip().lower()
        user = await db.scalar(
            select(VendorUser)
            .where(
                VendorUser.email == email,
                VendorUser.status == VendorUserStatus.ACTIVE,
                VendorUser.email_verified_at.is_(None),
            )
            .with_for_update(key_share=True)
        )
        if user is None:
            return None
        now = self._clock()
        try:
            await auth_tokens.end_unused(db, user.id, [TokenPurpose.VERIFY_EMAIL], now)
            token = self._issue_token(db, user.id, now)
            await db.commit()
        except Exception:
            await db.rollback()
            raise
        return self._verification_email(email, token)

    async def _create(
        self, db: AsyncSession, data: SignupData, email: str, slug: str, password_hash: str
    ) -> OutgoingEmail:
        now = self._clock()
        vendor = Vendor(
            name=data.brand_name.strip(),
            slug=slug,
            email=email,
            phone=data.phone.strip(),
            contact_name=data.contact_name.strip(),
            product_type=data.product_type,
            website_or_instagram=data.website_or_instagram,
            price_min_paise=data.price_min_paise,
            price_max_paise=data.price_max_paise,
            # The database's own clock: the seller login may not date it otherwise (0019).
            price_rule_accepted_at=func.now(),
        )
        db.add(vendor)
        await db.flush()
        owner = VendorUser(
            vendor_id=vendor.id,
            email=email,
            password_hash=password_hash,
            role=VendorUserRole.OWNER,
            status=VendorUserStatus.ACTIVE,
            terms_accepted_at=now,
        )
        db.add(owner)
        await db.flush()
        # The vendor created itself: the audit trail names the owner as the actor.
        db.add(
            VendorStatusEvent(
                vendor_id=vendor.id,
                from_status=None,
                to_status=VendorStatus.PENDING,
                actor_type=ActorType.VENDOR,
                actor_id=owner.id,
            )
        )
        # Everything else the brand told us, in the same transaction: all of it or none.
        for section, body in data.sections:
            await self._store_details.write(db, vendor.id, owner.id, section, body)
        rate = data.proposed_commission_bps
        if rate is not None:
            await self._commissions.apply(
                db,
                vendor.id,
                "proposed",
                ActorType.VENDOR,
                owner.id,
                lambda terms, rules: propose(terms, rate, rules),
            )
        token = self._issue_token(db, owner.id, now)
        await db.commit()
        return self._verification_email(email, token)

    def _issue_token(self, db: AsyncSession, user_id: uuid.UUID, now: datetime) -> str:
        return auth_tokens.issue_token(db, user_id, TokenPurpose.VERIFY_EMAIL, now, self._token_ttl)

    def _verification_email(self, email: str, token: str) -> OutgoingEmail:
        return OutgoingEmail(
            email,
            EmailTemplate.VERIFY_EMAIL,
            {
                "token": token,
                "expires_in_minutes": self._settings.email_verification_ttl_minutes,
            },
        )

    async def _email_taken(self, db: AsyncSession, email: str) -> bool:
        user = await db.scalar(select(VendorUser.id).where(VendorUser.email == email))
        if user is not None:
            return True
        return await db.scalar(select(Vendor.id).where(Vendor.email == email)) is not None

    async def _free_slug(self, db: AsyncSession, base: str) -> str:
        # `base` holds only [a-z0-9-], so it needs no LIKE escaping.
        taken = set(
            await db.scalars(
                select(Vendor.slug).where(or_(Vendor.slug == base, Vendor.slug.like(f"{base}-%")))
            )
        )
        return next_slug(base, taken)
