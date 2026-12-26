import asyncio
import uuid
from typing import Annotated, Literal, cast

from fastapi import APIRouter, Depends, Query, Request, Response
from pydantic import BaseModel, ConfigDict
from shazlo_security.rate_limit import Check
from sqlalchemy.ext.asyncio import AsyncSession

from vendor_api.api.common import no_store
from vendor_api.api.deps import (
    CurrentVendorUser,
    Limits,
    current_access_claims,
    current_vendor_user,
)
from vendor_api.core.errors import ApiError
from vendor_api.core.settings import Settings
from vendor_api.db.session import get_session
from vendor_api.services.import_template import csv_template, xlsx_template
from vendor_api.services.product_import import ImportMode, ImportReport, ProductImportService
from vendor_api.services.store_details import require_payout
from vendor_api.services.tokens import VendorClaims

router = APIRouter(prefix="/vendor/products/import", tags=["products-import"])

Db = Annotated[AsyncSession, Depends(get_session)]
Current = Annotated[CurrentVendorUser, Depends(current_vendor_user)]
Claims = Annotated[VendorClaims, Depends(current_access_claims)]

XLSX_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
# What a browser or a tool may call a spreadsheet or a CSV. The bytes decide the format (an .xlsx
# is a zip), so this only turns away things that are plainly something else.
ACCEPTED_TYPES = frozenset(
    {
        "text/csv",
        "application/csv",
        "text/plain",
        "application/vnd.ms-excel",
        XLSX_TYPE,
        "application/octet-stream",
    }
)


# The whole body must arrive within this many seconds: enough for the largest file on a slow phone
# connection, and no upload stays open for ever. Under the 120 that BodyLimitMiddleware gives a
# streamed body, counted from before this route starts, and that the portal waits: this route's own
# answer comes first.
READ_SECONDS = 110.0


def get_imports(request: Request) -> ProductImportService:
    return cast(ProductImportService, request.app.state.product_import)


Imports = Annotated[ProductImportService, Depends(get_imports)]


async def read_body(request: Request, limit: int) -> bytes:
    """The request body, refused as soon as it is over `limit` bytes (the declared length is
    checked first; a body that does not declare one is cut off while it streams in), and `408`
    when it has not all arrived within READ_SECONDS."""
    too_large = ApiError(
        413, "file_too_large", f"The file is larger than {limit // 1024} KB. Split it in parts"
    )
    declared = request.headers.get("content-length")
    if declared is not None and declared.isdigit() and int(declared) > limit:
        raise too_large
    chunks: list[bytes] = []
    total = 0
    try:
        async with asyncio.timeout(READ_SECONDS):
            async for chunk in request.stream():
                total += len(chunk)
                if total > limit:
                    raise too_large
                chunks.append(chunk)
    except TimeoutError as error:
        raise ApiError(
            408,
            "upload_timeout",
            "The file took too long to arrive. Check your connection and try again",
        ) from error
    return b"".join(chunks)


class RowErrorOut(BaseModel):
    # The row as numbered in the spreadsheet (the column names are row 1).
    row: int
    column: str | None
    code: str
    message: str


class ProductResultOut(BaseModel):
    """One row of the file: one product."""

    # The product's code; "" when there is no product (checked or rejected).
    sku: str
    rows: list[int]
    # created, unchanged (you already have a product of this name), valid (checked, nothing
    # written) or rejected (see `errors`).
    status: str
    product_id: uuid.UUID | None
    # The name on the row, to match photos to the new drafts.
    title: str


class SummaryOut(BaseModel):
    products: int
    created: int
    unchanged: int
    valid: int
    rejected: int
    rows_read: int
    rows_with_errors: int


class ImportReportOut(BaseModel):
    model_config = ConfigDict(
        json_schema_extra={
            "examples": [
                {
                    "mode": "import",
                    "file_format": "csv",
                    "committed": True,
                    "summary": {
                        "products": 2,
                        "created": 1,
                        "unchanged": 0,
                        "valid": 0,
                        "rejected": 1,
                        "rows_read": 2,
                        "rows_with_errors": 1,
                    },
                    "ignored_columns": [],
                    "products": [
                        {
                            "sku": "P-3F2B8C1E",
                            "rows": [2],
                            "status": "created",
                            "product_id": "3f2b8c1e-5a4d-4e7b-9c3a-1d2e3f4a5b6c",
                            "title": "Relaxed Linen Shirt",
                        },
                        {
                            "sku": "",
                            "rows": [3],
                            "status": "rejected",
                            "product_id": None,
                            "title": "Linen Trousers",
                        },
                    ],
                    "errors": [
                        {
                            "row": 3,
                            "column": "selling_price",
                            "code": "invalid_number",
                            "message": 'Must be a number above 0, like 1299. Found "1,299".',
                        }
                    ],
                    "errors_truncated": False,
                }
            ]
        }
    )

    mode: str
    file_format: str
    # Whether anything was written.
    committed: bool
    summary: SummaryOut
    ignored_columns: list[str]
    products: list[ProductResultOut]
    errors: list[RowErrorOut]
    # True if there are more errors than are listed (the first ones are).
    errors_truncated: bool


def report_out(report: ImportReport) -> ImportReportOut:
    return ImportReportOut(
        mode=report.mode,
        file_format=report.file_format,
        committed=report.committed,
        summary=SummaryOut(
            products=len(report.products),
            created=report.count("created"),
            unchanged=report.count("unchanged"),
            valid=report.count("valid"),
            rejected=report.count("rejected"),
            rows_read=report.rows_read,
            rows_with_errors=report.rows_with_errors,
        ),
        ignored_columns=report.ignored_columns,
        products=[
            ProductResultOut(
                sku=p.sku,
                rows=[p.number],
                status=p.status,
                product_id=p.product_id,
                title=p.name,
            )
            for p in report.products
        ],
        errors=[
            RowErrorOut(row=e.row, column=e.column, code=e.code, message=e.message)
            for e in report.errors
        ],
        errors_truncated=report.errors_truncated,
    )


@router.post(
    "",
    openapi_extra={
        "requestBody": {
            "required": True,
            "description": "The file itself, as the request body (not a multipart form).",
            "content": {
                "text/csv": {"schema": {"type": "string", "format": "binary"}},
                XLSX_TYPE: {"schema": {"type": "string", "format": "binary"}},
            },
        }
    },
)
async def import_products(
    request: Request,
    response: Response,
    db: Db,
    imports: Imports,
    limits: Limits,
    current: Current,
    claims: Claims,
    mode: Annotated[
        ImportMode,
        Query(
            description="`validate` writes nothing; `import` creates every valid product and "
            "reports the rest; `all_or_nothing` creates nothing unless the whole file is valid."
        ),
    ] = ImportMode.IMPORT,
) -> ImportReportOut:
    """Imports products from a `.xlsx` or `.csv` sent as the request body. Always `200` with a
    report listing every rejected row (row, column, reason); file-level problems are `413`, `415`
    or `422`, and a file that has not arrived within 110 seconds is `408 upload_timeout`. One row
    is one product, with all its sizes in `sizes_stock` (`S:4, M:6, XL:0`); the server makes the
    codes. Download the template for the columns. Imported products are drafts without photos. A
    product whose name is already used is left as it is (`unchanged`), so uploading the same file
    again creates nothing new. Imports of one vendor are saved one after the other; one that has
    waited a minute for its turn is `409 import_in_progress` (nothing was imported). Limited per
    vendor.
    `409 payout_required`, in every mode, until the owner has saved the payout details."""
    no_store(response)
    await require_payout(db, current.vendor.id)
    # The checks above opened a transaction. End it, so no database connection is held while Redis
    # answers and the file arrives, for as long as the client likes. A commit, not a rollback: it
    # leaves the loaded user and vendor readable (expire_on_commit=False), and nothing was written.
    await db.commit()
    settings = cast(Settings, request.app.state.settings)
    await limits.check(
        "bulk_import",
        [Check("vendor", str(current.vendor.id), settings.rate_limit_bulk_import_vendor)],
    )
    content_type = request.headers.get("content-type", "").split(";")[0].strip().lower()
    if content_type not in ACCEPTED_TYPES:
        raise ApiError(
            415, "unsupported_file_type", "Send a .xlsx or .csv file as the request body"
        )
    data = await read_body(request, settings.import_max_bytes)
    # Either may be disabled while the file arrives or the import waits for its turn.
    report = await imports.run(
        db,
        current.vendor,
        current.user.id,
        data,
        mode,
        confirm_access=lambda: current_vendor_user(claims, db),
    )
    return report_out(report)


@router.get(
    "/template",
    response_class=Response,
    responses={
        200: {
            "description": "The template file.",
            "content": {
                "text/csv": {"schema": {"type": "string"}},
                XLSX_TYPE: {"schema": {"type": "string", "format": "binary"}},
            },
        }
    },
)
async def import_template(
    current: Current,
    file_format: Annotated[Literal["xlsx", "csv"], Query(alias="format")] = "xlsx",
) -> Response:
    """The sample file: the columns, two example products and, in the Excel version, an
    instructions sheet. Uploading it untouched with `mode=validate` shows what a clean report
    looks like."""
    del current  # only here to require a signed-in vendor
    if file_format == "csv":
        content, media_type = csv_template(), "text/csv; charset=utf-8"
    else:
        content, media_type = xlsx_template(), XLSX_TYPE
    return Response(
        content,
        media_type=media_type,
        headers={
            "Content-Disposition": (
                f'attachment; filename="shazlo-products-template.{file_format}"'
            ),
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
        },
    )
