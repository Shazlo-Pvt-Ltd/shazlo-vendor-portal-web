import re
import unicodedata
import uuid
from datetime import datetime
from typing import Annotated, cast

from fastapi import APIRouter, Depends, Query, Request, Response
from pydantic import AfterValidator, BaseModel, Field, StringConstraints
from shazlo_auth import AccessClaims
from shazlo_auth.fastapi import AuthenticatedAdmin
from shazlo_security.passwords import MAX_PASSWORD_LENGTH
from sqlalchemy.ext.asyncio import AsyncSession

from identity_api.api.auth import no_store
from identity_api.api.deps import current_access_claims, require_role, token_session_version
from identity_api.core.errors import BODY_ERRORS, error_responses
from identity_api.core.validation import DatabaseText, without_nul
from identity_api.db.models import SUPER_ADMIN, Admin, Role
from identity_api.db.session import get_session
from identity_api.services.admins import Actor, AdminService

# Every endpoint here is for super_admin only (ADR 0009). One dependency object, so FastAPI
# runs the check once per request even where an endpoint also asks for the acting admin.
super_admin = require_role(SUPER_ADMIN)
# What every endpoint here can answer, on top of its own errors.
COMMON = ((401, ("unauthorized",)), (403, ("password_change_required", "forbidden")))
router = APIRouter(tags=["admins"], dependencies=[Depends(super_admin)])

Db = Annotated[AsyncSession, Depends(get_session)]

EMAIL_PATTERN = r"^[^@\s]+@[^@\s]+\.[^@\s]+$"
# Trimmed and lower-cased before the length and pattern checks, so " New@Shazlo.Test " is the
# same address as "new@shazlo.test" (and a duplicate of it is 409, not 422). The pattern lets a
# NUL through, which Postgres cannot compare.
Email = Annotated[
    str,
    StringConstraints(
        strip_whitespace=True, to_lower=True, min_length=3, max_length=320, pattern=EMAIL_PATTERN
    ),
    AfterValidator(without_nul),
]

# A display name is read by every signed-in admin (`/v1/admins/names`), so it must show what it
# holds. Refused: controls, lone surrogates (Postgres cannot store them), line and paragraph
# separators, and format characters, among them the bidirectional overrides and isolates
# (U+202A-202E, U+2066-2069) that make "Eve\u202eresU" show as another name, zero-width spaces and
# word joiners (U+200B, U+2060), and byte order marks.
_UNREADABLE_CATEGORIES = frozenset({"Cc", "Cf", "Cs", "Zl", "Zp"})
# The format characters names are written with: the zero-width (non-)joiners that shape Indic
# scripts and emoji, the soft hyphen, and the left-to-right, right-to-left and Arabic letter
# marks of mixed-direction names. A mark acts as one invisible letter of its direction; unlike
# an override or an isolate, it cannot reorder the letters around it.
_NAME_FORMAT_CHARACTERS = frozenset({"\u00ad", "\u061c", "\u200c", "\u200d", "\u200e", "\u200f"})
# The flags of England, Scotland and Wales: a black flag, tag characters, then a cancel tag. Tag
# characters anywhere else are hidden text.
_SUBDIVISION_FLAG = re.compile("\U0001f3f4[\U000e0020-\U000e007e]+\U000e007f")
# Letters and symbols that draw nothing: the Hangul fillers and the blank braille cell.
_FILLERS = frozenset({"\u115f", "\u1160", "\u3164", "\uffa0", "\u2800"})


def _readable(value: str) -> str:
    flagless = _SUBDIVISION_FLAG.sub("\U0001f3f4", value)
    if any(
        unicodedata.category(char) in _UNREADABLE_CATEGORIES and char not in _NAME_FORMAT_CHARACTERS
        for char in flagless
    ):
        raise ValueError("must not contain control or invisible formatting characters")
    # Something a reader can see: a letter, digit, punctuation mark or symbol that is not a
    # filler. Spaces, marks, variation selectors, joiners and direction marks (every
    # default-ignorable character) draw nothing on their own.
    if not any(
        unicodedata.category(char)[0] in "LNPS" and char not in _FILLERS for char in flagless
    ):
        raise ValueError("must contain something a reader can see")
    return value


# Trimmed before the length check, so a name of spaces is refused rather than stored as "".
DisplayName = Annotated[
    str,
    StringConstraints(strip_whitespace=True, min_length=1, max_length=200),
    AfterValidator(without_nul),
    AfterValidator(_readable),
]
# Past any real list; also keeps the OFFSET within what Postgres and the driver accept.
MAX_OFFSET = 100_000


def get_admin_service(request: Request) -> AdminService:
    return cast(AdminService, request.app.state.admins)


Service = Annotated[AdminService, Depends(get_admin_service)]


def acting_admin(
    admin: Annotated[AuthenticatedAdmin, Depends(super_admin)],
    claims: Annotated[AccessClaims, Depends(current_access_claims)],
) -> Actor:
    """The acting admin as the service checks them again under its locks. The version is the
    token's, so a change that ends the token ends the request too."""
    return Actor(admin.id, token_session_version(claims))


ActingAdmin = Annotated[Actor, Depends(acting_admin)]


class AdminOut(BaseModel):
    id: uuid.UUID
    email: str
    display_name: str
    roles: list[str]
    is_active: bool
    must_change_password: bool
    created_at: datetime
    last_login_at: datetime | None


class AdminList(BaseModel):
    items: list[AdminOut]
    total: int
    limit: int
    offset: int


class RoleOut(BaseModel):
    name: str
    description: str


class CreateAdminRequest(BaseModel):
    email: Email
    display_name: DisplayName
    password: str = Field(min_length=1, max_length=MAX_PASSWORD_LENGTH)
    roles: list[DatabaseText] = Field(min_length=1, max_length=20)


class UpdateAdminRequest(BaseModel):
    """Only the fields that are sent change."""

    display_name: DisplayName | None = Field(
        default=None,
        description="No screen sends this yet: it is for a super admin calling the API, to "
        "correct an admin's name after the invitation.",
    )
    roles: list[DatabaseText] | None = Field(default=None, min_length=1, max_length=20)
    is_active: bool | None = None


class ResetPasswordRequest(BaseModel):
    new_password: str = Field(min_length=1, max_length=MAX_PASSWORD_LENGTH)


def admin_out(admin: Admin) -> AdminOut:
    return AdminOut(
        id=admin.id,
        email=admin.email,
        display_name=admin.display_name,
        roles=sorted(role.name for role in admin.roles),
        is_active=admin.is_active,
        must_change_password=admin.must_change_password,
        created_at=admin.created_at,
        last_login_at=admin.last_login_at,
    )


def role_out(role: Role) -> RoleOut:
    return RoleOut(name=role.name, description=role.description)


@router.get("/roles", responses=error_responses(*COMMON))
async def list_roles(response: Response, db: Db, service: Service) -> list[RoleOut]:
    no_store(response)
    return [role_out(role) for role in await service.list_roles(db)]


@router.get("/admins", responses=error_responses(*COMMON, (422, ("validation_error",))))
async def list_admins(
    response: Response,
    db: Db,
    service: Service,
    limit: Annotated[int, Query(ge=1, le=100)] = 25,
    offset: Annotated[int, Query(ge=0, le=MAX_OFFSET)] = 0,
    q: Annotated[
        DatabaseText | None, Query(max_length=200, description="Email or name contains")
    ] = None,
    role: Annotated[DatabaseText | None, Query(max_length=64)] = None,
    is_active: bool | None = None,
) -> AdminList:
    no_store(response)
    page = await service.list_admins(
        db, limit=limit, offset=offset, query=q, role=role, is_active=is_active
    )
    return AdminList(
        items=[admin_out(admin) for admin in page.items],
        total=page.total,
        limit=page.limit,
        offset=page.offset,
    )


@router.post(
    "/admins",
    status_code=201,
    responses=error_responses(
        *COMMON,
        (409, ("email_taken",)),
        *BODY_ERRORS,
        (422, ("weak_password", "unknown_role", "validation_error")),
    ),
)
async def create_admin(
    body: CreateAdminRequest, response: Response, db: Db, service: Service, actor: ActingAdmin
) -> AdminOut:
    """The new admin must change the initial password at the first sign-in."""
    no_store(response)
    admin = await service.create_admin(
        db,
        actor=actor,
        email=body.email,
        display_name=body.display_name,
        password=body.password,
        roles=body.roles,
    )
    response.headers["Location"] = f"/v1/admins/{admin.id}"
    return admin_out(admin)


@router.get(
    "/admins/{admin_id}",
    responses=error_responses(*COMMON, (404, ("admin_not_found",)), (422, ("validation_error",))),
)
async def get_admin(admin_id: uuid.UUID, response: Response, db: Db, service: Service) -> AdminOut:
    """One admin account.

    No screen calls this (Admins & roles reads the list): it is for API clients run by a super
    admin, and it is the address in the `Location` header of `POST /v1/admins`."""
    no_store(response)
    return admin_out(await service.get_admin(db, admin_id))


@router.patch(
    "/admins/{admin_id}",
    responses=error_responses(
        *COMMON,
        (404, ("admin_not_found",)),
        (409, ("cannot_deactivate_self", "last_super_admin")),
        *BODY_ERRORS,
        (422, ("unknown_role", "validation_error")),
    ),
)
async def update_admin(
    admin_id: uuid.UUID,
    body: UpdateAdminRequest,
    response: Response,
    db: Db,
    service: Service,
    actor: ActingAdmin,
) -> AdminOut:
    no_store(response)
    admin = await service.update_admin(
        db,
        admin_id,
        actor=actor,
        display_name=body.display_name,
        roles=body.roles,
        is_active=body.is_active,
    )
    return admin_out(admin)


@router.post(
    "/admins/{admin_id}/reset-password",
    status_code=204,
    responses=error_responses(
        *COMMON,
        (404, ("admin_not_found",)),
        (409, ("cannot_reset_self",)),
        *BODY_ERRORS,
        (422, ("weak_password", "validation_error")),
    ),
)
async def reset_password(
    admin_id: uuid.UUID,
    body: ResetPasswordRequest,
    db: Db,
    service: Service,
    actor: ActingAdmin,
) -> Response:
    """Sets a temporary password and ends all of the admin's sessions."""
    await service.reset_password(db, admin_id, body.new_password, actor=actor)
    response = Response(status_code=204)
    no_store(response)
    return response
