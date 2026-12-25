"""What a product needs before it can be sent for review (#288): the store details and the nine
photos, shared by the tests that submit products through the API."""

import uuid
from typing import Any

from conftest import Tenant
from factories import saved_asset
from sqlalchemy.ext.asyncio import AsyncSession

from vendor_api.db.models import AssetKind, StoreDetails

NAMED = ("front", "back", "detail", "worn")
REQUIRED_ANGLES = [*NAMED, *["tryon"] * 5]


async def complete_store(session: AsyncSession, vendor_id: uuid.UUID) -> None:
    """Every required store-details topic saved (as the owner writes it, for speed)."""
    # merge: a row may exist (signup starts one).
    await session.merge(
        StoreDetails(
            vendor_id=vendor_id,
            sells="women",
            city="Jaipur",
            contact_name="Meera",
            contact_phone="9829012345",
            contact_email="meera@rangrez.in",
            delivery={"mode": "shazlo", "pickup_address": {"line1": "1 Road", "pin": "302001"}},
            return_window_days=0,
            pod_cash=True,
            pod_upi=True,
            payout_method="upi",
            payout_upi_masked="me•••@okaxis",
            payout_secret=b"x" * 40,
            payout_key_id="k1",
        )
    )
    await session.commit()


async def photos(
    session: AsyncSession, tenant: Tenant, angles: list[str] = REQUIRED_ANGLES
) -> list[dict[str, Any]]:
    """Image bodies over ready product photos of the tenant, one per angle."""
    await session.refresh(tenant.vendor)
    await session.refresh(tenant.owner)
    assets = [
        await saved_asset(
            session,
            tenant.vendor,
            tenant.owner,
            public_id=f"shazlo/{tenant.vendor.slug}/{uuid.uuid4().hex}",
            kind=AssetKind.PRODUCT_IMAGE,
        )
        for _ in angles
    ]
    await session.commit()
    return [
        {"asset_id": str(asset.id), "alt_text": None, "angle": angle}
        for asset, angle in zip(assets, angles, strict=True)
    ]
