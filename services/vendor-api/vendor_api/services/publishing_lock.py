"""The lock that keeps the writers of one vendor's central-app events apart."""

import uuid
from collections.abc import Sequence

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession


async def lock_publishing(db: AsyncSession, vendor_ids: Sequence[uuid.UUID]) -> None:
    """Held until the transaction ends: a vendor's change of status, a review decision about the
    vendor, and a reconciliation or resync of anything of it run one after the other. The vendor's
    row cannot do this: the worker may not lock it, and the others leave it open to foreign keys
    (see `VendorAccountService._locked`). Take it after the vendor's row and before any product
    or page. Several vendors are locked in one order, so two callers cannot deadlock."""
    await db.execute(
        text(
            "SELECT pg_advisory_xact_lock(key) FROM (SELECT DISTINCT "
            "hashtextextended('vendor-publishing:' || id, 0) AS key "
            "FROM unnest(CAST(:ids AS text[])) AS id ORDER BY key) AS keys"
        ),
        {"ids": [str(vendor_id) for vendor_id in vendor_ids]},
    )
