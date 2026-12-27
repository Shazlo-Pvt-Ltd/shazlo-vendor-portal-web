from typing import Annotated

from fastapi import APIRouter, Depends, Response

from identity_api.api.auth import AdminProfile, no_store, profile_of
from identity_api.api.deps import current_admin
from identity_api.core.errors import error_responses
from identity_api.db.models import Admin

router = APIRouter(tags=["me"])


@router.get(
    "/me",
    responses=error_responses((401, ("unauthorized",)), (403, ("password_change_required",))),
)
async def me(response: Response, admin: Annotated[Admin, Depends(current_admin)]) -> AdminProfile:
    """The signed-in admin. Profile fields only: no password hash, no tokens.

    No screen calls this (sign-in and refresh already return the profile): it is for API clients
    and operators holding an access token, to see which account and roles it stands for now."""
    no_store(response)
    return profile_of(admin)
