"""A vendor's size charts, read by reviewers beside a product under review (#439).

Read only, and on the admin app only: a brand edits its chart through `api/size_charts.py`.
"""

import uuid
from typing import Annotated

from fastapi import APIRouter, Depends, Response
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from vendor_api.api.admin import reviewer_dependency
from vendor_api.api.common import no_store
from vendor_api.api.size_charts import Charts, SizeChartOut, chart_group, size_chart_out
from vendor_api.db.models import Vendor
from vendor_api.db.session import get_session
from vendor_api.services.vendor_accounts import VENDOR_NOT_FOUND

router = APIRouter(
    prefix="/admin/vendors", tags=["admin"], dependencies=[Depends(reviewer_dependency)]
)

Db = Annotated[AsyncSession, Depends(get_session)]


@router.get("/{vendor_id}/size-charts/{group}")
async def get_vendor_size_chart(
    vendor_id: uuid.UUID, group: str, response: Response, db: Db, charts: Charts
) -> SizeChartOut:
    """The vendor's **current** chart for a group (`bottoms`, `tops`, `dresses`, `jackets`): not a
    copy taken when a product was sent for review, so it may have changed since. Empty, with a
    null `updated_at`, when none is saved. `404` for an unknown vendor or any other group."""
    no_store(response)
    asked = chart_group(group)
    if await db.scalar(select(Vendor.id).where(Vendor.id == vendor_id)) is None:
        raise VENDOR_NOT_FOUND
    return size_chart_out(await charts.get(db, vendor_id, asked))
