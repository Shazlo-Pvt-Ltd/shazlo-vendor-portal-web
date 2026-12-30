"""Values of live sizes changed without a review (#437).

A revision's own value is what was approved. A current value replaces it only when it was changed
after that revision was submitted: approving a revision submitted later brings its own values
back, with nothing to delete. An unsubmitted revision always has its own.
"""

import uuid
from typing import Any

from sqlalchemy import ColumnElement, select
from sqlalchemy.ext.asyncio import AsyncSession

from vendor_api.db.models import ProductRevision, VariantCurrentValue


def stock_counts(submitted_at: Any) -> ColumnElement[bool]:
    """Whether a row's stock replaces that of a revision submitted at `submitted_at`."""
    condition: ColumnElement[bool] = VariantCurrentValue.stock_changed_at > submitted_at
    return condition


async def newer_stock(db: AsyncSession, revision: ProductRevision) -> dict[uuid.UUID, int]:
    """By variant, the stock that replaces the revision's own."""
    if revision.submitted_at is None:
        return {}
    rows = await db.execute(
        select(VariantCurrentValue.variant_id, VariantCurrentValue.stock).where(
            VariantCurrentValue.product_id == revision.product_id,
            stock_counts(revision.submitted_at),
        )
    )
    return {row.variant_id: row.stock for row in rows}
