"""The signed-in brand's size charts, one per group of product types (#265). Vendor tokens only;
the whole team reads and saves them."""

from typing import Annotated

from fastapi import APIRouter, Depends, Response
from sqlalchemy.ext.asyncio import AsyncSession

from vendor_api.api.common import no_store
from vendor_api.api.deps import CurrentVendorUser, current_vendor_user, limit_store_writes
from vendor_api.api.views import Charts, SizeChartOut, chart_group, size_chart_out
from vendor_api.db.session import get_session
from vendor_api.services.size_charts import SizeChartIn

router = APIRouter(prefix="/vendor/size-charts", tags=["size-charts"])

Db = Annotated[AsyncSession, Depends(get_session)]
Current = Annotated[CurrentVendorUser, Depends(current_vendor_user)]


@router.get("/{group}")
async def get_size_chart(
    group: str, response: Response, db: Db, charts: Charts, current: Current
) -> SizeChartOut:
    """The brand's chart for a group (`bottoms`, `tops`, `dresses`, `jackets`); empty when none
    is saved. `404` for any other group."""
    no_store(response)
    return size_chart_out(await charts.get(db, current.vendor.id, chart_group(group)))


@router.put("/{group}", dependencies=[Depends(limit_store_writes)])
async def save_size_chart(
    group: str, body: SizeChartIn, response: Response, db: Db, charts: Charts, current: Current
) -> SizeChartOut:
    """Replaces the brand's chart for a group. Sizes and measurements must be the group's; values
    are centimetres above 0 and up to 300 with one decimal at most. `photo_asset_id` is one of
    the brand's own ready `size_chart` images (sign the upload with kind `size_chart`). An empty
    chart without a photo deletes it."""
    no_store(response)
    group_id = chart_group(group)
    view = await charts.save(db, current.vendor.id, current.user.id, group_id, body)
    return size_chart_out(view)
