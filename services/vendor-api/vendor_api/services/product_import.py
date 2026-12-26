"""Bulk product import: one spreadsheet, one row per product, a report for every row.

**The sheet** is the requirements PDF's: `product_name, gender, product_type, main_colour,
other_colours, selling_price, sizes_stock, description, material, mrp` (`other_colours` and `mrp`
are optional). All of a product's sizes and their stock are in one cell (`S:4, M:6, L:3, XL:0`),
prices are in rupees, and the server makes the product and size codes. A file with the old
columns (one row per variant) is refused with the new ones named. Photos cannot be imported (an
image is an uploaded asset): imported products are drafts, and the vendor adds photos afterwards
and submits them.

**Rules are the API's rules.** Each row is finished through `CreateProductBody`, the model `POST
/v1/vendor/products` uses, so a row that imports could also have been created by hand. This module
and `import_rules` add what only a spreadsheet needs: reading words and amounts as a seller types
them, refusing formulas and cells a spreadsheet would run as one, and naming the row and column of
every problem in the words the portal shows.

**What gets written** depends on the mode: `validate` writes nothing; `import` creates every
product whose row is valid and reports the rest; `all_or_nothing` creates nothing unless the whole
file is valid. Products are created in one transaction, each inside a savepoint, so a product is
never half made.

**Importing the same file again creates nothing new.** A product whose name the vendor already
uses (letter case and spacing aside; archived products do not count) is reported as `unchanged`
and left as it is. Imports of one vendor run one after the other, so two at once cannot both make
the same product. One that waits for its turn holds no database connection, and after a minute it
gives up with `409 import_in_progress`.
"""

import asyncio
import math
import re
import uuid
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager, nullcontext
from dataclasses import dataclass, field
from datetime import date, datetime, time, timedelta
from decimal import Decimal
from enum import StrEnum
from typing import Any

from pydantic import ValidationError
from pydantic_core import PydanticCustomError
from sqlalchemy import or_, select, text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.concurrency import run_in_threadpool

from vendor_api.api.products import CreateProductBody
from vendor_api.core.colours import MAX_OTHER_COLOURS, tidy_colour
from vendor_api.core.errors import ApiError
from vendor_api.core.settings import Settings
from vendor_api.db.models import Product, ProductRevision, ProductStatus, Vendor
from vendor_api.services import import_rules as rules
from vendor_api.services.import_rules import COLUMNS, REQUIRED
from vendor_api.services.import_sheet import MAX_CELL_CHARS, Cell, SheetRow, read_sheet
from vendor_api.services.products import ProductContent, ProductService, conflict_of

__all__ = ["COLUMNS", "REQUIRED", "ImportMode", "ProductImportService", "check_rows"]

# A cell that starts with one of these is run as a formula by Excel, LibreOffice and Google Sheets
# (and `\t`, `\r` are used to hide one). Such text is refused instead of stored, so it can never
# come back out in an export that someone opens in a spreadsheet.
FORMULA_STARTS = ("=", "+", "-", "@", "\t", "\r")
FORMULA_STARTS_NUMERIC = ("=", "@", "\t", "\r")
CONTROL = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")
RUPEES = re.compile(r"[0-9]{1,7}(\.[0-9]{1,2})?")
PRICE_COLUMNS = ("selling_price", "mrp")
MAX_REPORTED_ERRORS = 500
# A made product code that is already used (it is random) is tried again this often.
_CODE_ATTEMPTS = 3
# Imports that may write at the same time in one process. Each holds a database connection for as
# long as its products take, so they may never use up the pool that every other request needs.
WRITERS = 2
# How long an import waits for its turn to write, and how often it asks.
TURN_SECONDS = 60.0
TURN_POLL_SECONDS = 0.25
IMPORT_IN_PROGRESS = ApiError.kind(
    409,
    "import_in_progress",
    "Another import is still being saved, so nothing was imported. Try again in a few minutes",
)
# The column a field of `CreateProductBody` came from, and what to say when its text is too long.
BODY_FIELD_COLUMNS = {
    "title": "product_name",
    "description": "description",
    "category": "product_type",
    "gender": "gender",
    "fabric": "material",
    "main_colour": "main_colour",
    "other_colours": "other_colours",
    "variants": "sizes_stock",
}
TOO_LONG = {
    "product_name": "Keep the product name under 200 characters.",
    "description": "Keep the description under 4,000 characters.",
    "material": "Keep the material under 80 characters.",
}


class ImportMode(StrEnum):
    VALIDATE = "validate"
    IMPORT = "import"
    ALL_OR_NOTHING = "all_or_nothing"


@dataclass(frozen=True)
class RowError:
    row: int
    column: str | None
    code: str
    message: str


@dataclass
class ImportRow:
    """One row of the sheet: one product."""

    number: int
    name: str = ""
    content: ProductContent | None = None
    errors: list[RowError] = field(default_factory=list)
    # created | unchanged | valid (checked, nothing written) | rejected
    status: str = "valid"
    product_id: uuid.UUID | None = None
    # The product's code, once there is a product.
    sku: str = ""

    def fail(self, column: str | None, code: str, message: str) -> None:
        self.errors.append(RowError(self.number, column, code, message))


@dataclass
class ImportReport:
    mode: ImportMode
    file_format: str
    rows_read: int
    ignored_columns: list[str]
    committed: bool
    products: list[ImportRow]
    errors: list[RowError] = field(default_factory=list)
    errors_truncated: bool = False
    rows_with_errors: int = 0

    def count(self, status: str) -> int:
        return sum(1 for product in self.products if product.status == status)


class CellError(Exception):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


# --- Reading cells -----------------------------------------------------------------------


def read_text(cell: Cell, numeric: bool = False) -> str | None:
    """The cell as trimmed text, or None if it is empty. Refuses formulas and anything a
    spreadsheet would run as one. In a number column a leading `-` or `+` is a sign, not a
    formula: the number checks refuse a negative amount with a clearer message."""
    value = cell.value
    if cell.formula:
        raise CellError("formula", "Formulas are not allowed. Paste the value, not the formula")
    if value is None:
        return None
    if isinstance(value, bool):
        text_value = "yes" if value else "no"
    elif isinstance(value, int | float | Decimal):
        text_value = _number_text(value)
    elif isinstance(value, datetime | date | time | timedelta):
        raise CellError("invalid_text", "This cell holds a date or time, not text")
    elif isinstance(value, str):
        text_value = value.strip()
    else:
        raise CellError("invalid_text", "This cell holds something that is not text or a number")
    if not text_value:
        return None
    if len(text_value) > MAX_CELL_CHARS:
        raise CellError("too_long", f"Text is longer than {MAX_CELL_CHARS} characters")
    if CONTROL.search(text_value):
        raise CellError("invalid_characters", "Text contains control characters")
    if text_value.startswith(FORMULA_STARTS_NUMERIC if numeric else FORMULA_STARTS):
        raise CellError(
            "formula_like",
            f"Text may not start with {text_value[0]!r}: a spreadsheet would run it as a "
            "formula. Remove that character",
        )
    return text_value


def _number_text(value: float | Decimal) -> str:
    if isinstance(value, float):
        if math.isnan(value) or math.isinf(value):
            raise CellError("invalid_number", "This is not a number")
        if value == int(value):
            return str(int(value))
    return str(value)


def _paise(amount: str) -> int | None:
    """Rupees such as `999` or `999.50` as exact paise; None for anything else, 0 included."""
    if not RUPEES.fullmatch(amount):
        return None
    return int(Decimal(amount) * 100) or None


def _read_cells(row: ImportRow, cells: dict[str, Cell]) -> dict[str, str]:
    """The row's text by column: "" for an empty cell. A cell that cannot be read is reported
    and left out."""
    values: dict[str, str] = {}
    for column in COLUMNS:
        cell = cells.get(column, Cell(None))
        try:
            values[column] = read_text(cell, numeric=column in PRICE_COLUMNS) or ""
        except CellError as error:
            message = error.message
            if column == "sizes_stock" and error.code == "invalid_text":
                message = (
                    "Excel read this cell as a date or time. Type it as text, like S:4, M:6, L:3."
                )
            row.fail(column, error.code, message)
    return values


def _check_row(number: int, cells: dict[str, Cell]) -> ImportRow:
    row = ImportRow(number)
    values = _read_cells(row, cells)
    payload: dict[str, Any] = {}

    def typed(column: str) -> str | None:
        """The cell's text, or None (with the problem noted) when there is nothing to check."""
        if column not in values:
            return None
        if not values[column]:
            message = rules.NAME_REQUIRED if column == "product_name" else rules.required(column)
            row.fail(column, "required", message)
            return None
        return values[column]

    if name := typed("product_name"):
        row.name = payload["title"] = name
    if gender := typed("gender"):
        payload["gender"] = rules.match_gender(gender)
        if payload["gender"] is None:
            row.fail("gender", "invalid_value", rules.gender_unknown(gender))
    if kind := typed("product_type"):
        listed = rules.match_product_type(kind)
        if listed is None:
            row.fail("product_type", "invalid_value", rules.type_unknown(kind))
        else:
            payload["category"] = listed.lower()
    if main := typed("main_colour"):
        payload["main_colour"] = _colour(row, "main_colour", main)
    others = [p.strip() for p in re.split(r"[,/;|]", values.get("other_colours", "")) if p.strip()]
    payload["other_colours"] = _other_colours(row, others, payload.get("main_colour"))

    price = None
    if amount := typed("selling_price"):
        price = _paise(amount)
        if price is None:
            row.fail("selling_price", "invalid_number", rules.price_unreadable(amount))
    sizes: list[tuple[str, int]] = []
    if "sizes_stock" in values:
        try:
            sizes = rules.parse_sizes_stock(values["sizes_stock"])
        except rules.SizesError as error:
            row.fail("sizes_stock", "invalid_value", str(error))
    if description := typed("description"):
        payload["description"] = description
    if material := typed("material"):
        payload["fabric"] = material
    mrp = None
    if amount := values.get("mrp"):
        mrp = _paise(amount)
        if mrp is None:
            row.fail("mrp", "invalid_number", rules.price_unreadable(amount))
        elif price is not None and mrp < price:
            row.fail("mrp", "invalid_value", rules.MRP_BELOW_PRICE)

    if not row.errors:
        payload["variants"] = [
            {"size": size, "price_paise": price, "mrp_paise": mrp, "stock": stock}
            for size, stock in sizes
        ]
        try:
            row.content = CreateProductBody.model_validate(payload).to_content()
        except ValidationError as error:
            _map_validation_errors(row, error)
    if row.errors:
        row.status = "rejected"
    return row


def _colour(row: ImportRow, column: str, typed: str) -> str | None:
    try:
        return tidy_colour(typed)
    except PydanticCustomError as error:
        row.fail(column, "invalid_value", rules.colour_unreadable(typed, error.message()))
        return None


def _other_colours(row: ImportRow, typed: list[str], main: str | None) -> list[str]:
    colours: list[str] = []
    # One more than allowed is enough to say there are too many.
    for part in typed[: MAX_OTHER_COLOURS + 1]:
        colour = _colour(row, "other_colours", part)
        if colour is None:
            return []
        colours.append(colour)
    seen = {colour.lower() for colour in colours}
    if len(colours) > MAX_OTHER_COLOURS:
        row.fail("other_colours", "too_many", rules.OTHER_COLOURS_MAX)
    elif len(seen) != len(colours) or (main and main.lower() in seen):
        row.fail("other_colours", "invalid_value", rules.OTHER_COLOURS_REPEAT)
    return colours


def _map_validation_errors(row: ImportRow, error: ValidationError) -> None:
    """The API's own validation said no: name the column."""
    for item in error.errors():
        location = [part for part in item["loc"] if part != "body"]
        column = BODY_FIELD_COLUMNS.get(str(location[0])) if location else None
        message = str(item["msg"]).removeprefix("Value error, ")
        if item["type"] in ("string_too_long", "too_long") and column in TOO_LONG:
            message = TOO_LONG[column]
        row.fail(column, "invalid_value", message)


def check_rows(rows: list[SheetRow]) -> list[ImportRow]:
    """Everything that can be checked without the database."""
    checked = [_check_row(row.number, row.cells) for row in rows]
    first_row: dict[str, int] = {}
    for row in checked:
        if not row.name:
            continue
        first = first_row.setdefault(rules.name_key(row.name), row.number)
        if first != row.number:
            row.fail("product_name", "duplicate_product", rules.name_repeated(first))
            row.status, row.content = "rejected", None
    return checked


def _refuse_old_columns(names: list[str]) -> None:
    if "product_name" not in names and "sku" in names and {"variant_sku", "title"} & set(names):
        raise ApiError(
            422,
            "missing_columns",
            "This file uses the old template (one row per size, with codes). Download the new "
            "template and use one row per product, with these columns: " + ", ".join(COLUMNS),
        )


class ProductImportService:
    """Reads, checks and (depending on the mode) imports a product spreadsheet. See the module
    docstring for the sheet, the rules and what each mode writes."""

    def __init__(self, settings: Settings, products: ProductService) -> None:
        self._settings = settings
        self._products = products
        self._writers = asyncio.Semaphore(WRITERS)

    async def run(
        self,
        db: AsyncSession,
        vendor: Vendor,
        user_id: uuid.UUID,
        data: bytes,
        mode: ImportMode,
        confirm_access: Callable[[], Awaitable[object]],
    ) -> ImportReport:
        """`confirm_access` raises when the user or the vendor may no longer do this. It is asked
        after every wait, right before the first use of the catalogue. No database connection is
        held until then."""
        sheet = await run_in_threadpool(
            read_sheet,
            data,
            max_rows=self._settings.import_max_rows,
            known=COLUMNS,
            required=REQUIRED,
            check_header=_refuse_old_columns,
        )
        rows = await run_in_threadpool(check_rows, sheet.rows)
        report = ImportReport(
            mode=mode,
            file_format=sheet.format,
            rows_read=len(sheet.rows),
            ignored_columns=sheet.ignored_columns,
            committed=False,
            products=rows,
        )
        writes = mode != ImportMode.VALIDATE
        async with self._turn(db, vendor.id) if writes else nullcontext():
            await confirm_access()
            await self._mark_existing(db, vendor.id, rows)
            creatable = [row for row in rows if row.status == "valid"]
            stop = mode == ImportMode.ALL_OR_NOTHING and any(r.status == "rejected" for r in rows)
            if writes and creatable and not stop:
                await self._create(db, vendor, user_id, creatable, atomic=mode != ImportMode.IMPORT)
                report.committed = any(row.status == "created" for row in rows)
        self._finish(report)
        return report

    @asynccontextmanager
    async def _turn(self, db: AsyncSession, vendor_id: uuid.UUID) -> AsyncIterator[None]:
        """The right to write: one import per vendor, on all processes, and WRITERS in this one.
        The vendor's lock is held until the transaction ends, so the next import of this vendor sees
        what this one made. The lock is asked for and never waited for: a waiting query would hold a
        database connection."""
        clock = asyncio.get_running_loop()
        deadline = clock.time() + TURN_SECONDS
        while True:
            try:
                async with asyncio.timeout_at(deadline):
                    await self._writers.acquire()
            except TimeoutError as error:
                raise IMPORT_IN_PROGRESS from error
            try:
                locked = await db.scalar(
                    text("SELECT pg_try_advisory_xact_lock(hashtextextended(:key, 0))"),
                    {"key": f"product-import:{vendor_id}"},
                )
                if locked:
                    yield
                # Gives the connection back (and the lock, when nothing was created).
                await db.commit()
            except BaseException:
                await db.rollback()
                raise
            finally:
                self._writers.release()
            if locked:
                return
            if clock.time() >= deadline:
                raise IMPORT_IN_PROGRESS
            await asyncio.sleep(TURN_POLL_SECONDS)

    async def _mark_existing(
        self, db: AsyncSession, vendor_id: uuid.UUID, rows: list[ImportRow]
    ) -> None:
        """Rows that name a product the vendor already has are `unchanged`: never written. One
        query, whatever the size of the file and of the catalogue."""
        if not any(row.status == "valid" for row in rows):
            return
        newest = (
            select(ProductRevision.id)
            .where(ProductRevision.product_id == Product.id)
            .order_by(ProductRevision.version.desc())
            .limit(1)
            .correlate(Product)
            .scalar_subquery()
        )
        found = await db.execute(
            select(ProductRevision.title, Product.id, Product.sku)
            .join(Product, Product.id == ProductRevision.product_id)
            .where(
                Product.vendor_id == vendor_id,
                Product.status != ProductStatus.ARCHIVED,
                or_(
                    ProductRevision.id == newest,
                    ProductRevision.id == Product.live_revision_id,
                ),
            )
            .order_by(Product.created_at, Product.id)
        )
        existing: dict[str, tuple[uuid.UUID, str]] = {}
        for title, product_id, sku in found:
            existing.setdefault(rules.name_key(title), (product_id, sku))
        for row in rows:
            match = existing.get(rules.name_key(row.name))
            if row.status == "valid" and match:
                row.status = "unchanged"
                row.product_id, row.sku = match

    async def _create(
        self,
        db: AsyncSession,
        vendor: Vendor,
        user_id: uuid.UUID,
        rows: list[ImportRow],
        *,
        atomic: bool,
    ) -> None:
        """Creates the products in one transaction, each inside a savepoint. With `atomic` the
        first failure undoes everything."""
        try:
            for row in rows:
                try:
                    product = await self._create_one(db, vendor, user_id, row)
                except (IntegrityError, ApiError) as error:
                    problem = self._problem_of(error)
                    row.fail(None, problem.code, problem.message)
                    row.status = "rejected"
                    if atomic:
                        raise
                    continue
                row.status = "created"
                row.product_id, row.sku = product.id, product.sku
            await db.commit()
        except (IntegrityError, ApiError):
            await db.rollback()
            for row in rows:
                if row.status == "created":
                    row.status, row.product_id, row.sku = "valid", None, ""
        except BaseException:
            await db.rollback()
            raise

    async def _create_one(
        self, db: AsyncSession, vendor: Vendor, user_id: uuid.UUID, row: ImportRow
    ) -> Product:
        assert row.content is not None  # noqa: S101 (a valid row has its content)
        for tried in range(1, _CODE_ATTEMPTS + 1):
            try:
                async with db.begin_nested():
                    return await self._products.stage_create(db, vendor, user_id, None, row.content)
            except IntegrityError as error:
                if tried == _CODE_ATTEMPTS or "sku_key" not in str(error.orig):
                    raise
        raise AssertionError("unreachable")

    @staticmethod
    def _problem_of(error: IntegrityError | ApiError) -> ApiError:
        if isinstance(error, ApiError):
            return error
        try:
            return conflict_of(error)
        except IntegrityError:
            return ApiError(409, "conflict", "This product could not be saved")

    # --- The report --------------------------------------------------------------------------

    def _finish(self, report: ImportReport) -> None:
        """The errors in row and column order. When there are too many to list, every row with a
        problem still gets one."""
        errors = sorted(
            (error for row in report.products for error in row.errors),
            key=lambda e: (e.row, COLUMNS.index(e.column) if e.column else len(COLUMNS)),
        )
        first_by_row: dict[int, int] = {}
        for index, error in enumerate(errors):
            first_by_row.setdefault(error.row, index)
        report.rows_with_errors = len(first_by_row)
        if len(errors) > MAX_REPORTED_ERRORS:
            keep = set(first_by_row.values())
            spare = max(0, MAX_REPORTED_ERRORS - len(keep))
            keep.update([i for i in range(len(errors)) if i not in keep][:spare])
            report.errors = [error for i, error in enumerate(errors) if i in keep]
        else:
            report.errors = errors
        report.errors_truncated = len(report.errors) < len(errors)
