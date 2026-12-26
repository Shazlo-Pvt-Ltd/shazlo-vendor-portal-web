"""The bulk product import over HTTP: the template, the report, every mode, existing products,
concurrency and bad files. One row of the file is one product."""

import time
import uuid
from collections.abc import AsyncIterator, Callable
from typing import Any

import httpx
import pytest
from conftest import Tenant, Tenants
from import_files import (
    IMPORT_COLUMNS,
    bloated_strings,
    csv_bytes,
    good_row,
    product_csv,
    product_row,
    product_xlsx,
    with_parts,
)
from shazlo_security.asgi import BodyLimitMiddleware
from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from vendor_api.core.errors import ApiError
from vendor_api.core.settings import Settings
from vendor_api.db.models import Product, ProductVariant
from vendor_api.services.product_import import ProductImportService
from vendor_api.services.products import ProductContent, ProductService

# Every product here is added by a vendor that has saved its payout.
pytestmark = pytest.mark.usefixtures("payouts")

URL = "/v1/vendor/products/import"
CSV = "text/csv"
XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
TEMPLATE_NAME = "shazlo-products-template"


def bearer(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


async def upload(
    tenants: Tenants,
    tenant: Tenant,
    data: bytes | AsyncIterator[bytes],
    *,
    content_type: str | None = CSV,
    mode: str | None = None,
    token: str | None = None,
) -> httpx.Response:
    headers = bearer(token or tenant.owner_token)
    if content_type is not None:
        headers["Content-Type"] = content_type
    return await tenants.api.http.post(
        URL + (f"?mode={mode}" if mode else ""), content=data, headers=headers
    )


async def products_of(session: AsyncSession, vendor_id: uuid.UUID) -> list[Product]:
    result = await session.scalars(
        select(Product)
        .where(Product.vendor_id == vendor_id)
        .order_by(Product.sku_key)
        .execution_options(populate_existing=True)
    )
    return list(result)


async def count(session: AsyncSession, model: Any, vendor_id: uuid.UUID) -> int:
    return (
        await session.scalar(
            select(func.count()).select_from(model).where(model.vendor_id == vendor_id)
        )
        or 0
    )


def two_products() -> list[dict[str, Any]]:
    return [product_row(), product_row(product_name="Linen Trousers", sizes_stock="28:3, 30:5")]


def summary(response: httpx.Response) -> dict[str, Any]:
    assert response.status_code == 200, response.text
    body: dict[str, Any] = response.json()["summary"]
    return body


def errors(response: httpx.Response) -> list[tuple[int, str | None, str]]:
    return [(e["row"], e["column"], e["code"]) for e in response.json()["errors"]]


async def titles(tenants: Tenants, tenant: Tenant) -> list[str]:
    response = await tenants.api.http.get(
        "/v1/vendor/products?limit=100", headers=bearer(tenant.owner_token)
    )
    return sorted(item["title"] for item in response.json()["items"])


# --- The template ------------------------------------------------------------------------


@pytest.mark.parametrize(("fmt", "media"), [("csv", "text/csv"), ("xlsx", XLSX), (None, XLSX)])
async def test_the_template_downloads_as_a_file(
    tenants: Tenants, fmt: str | None, media: str
) -> None:
    query = f"?format={fmt}" if fmt else ""
    response = await tenants.api.http.get(
        f"{URL}/template{query}", headers=bearer(tenants.a.owner_token)
    )
    assert response.status_code == 200
    assert response.headers["content-type"].startswith(media)
    extension = fmt or "xlsx"
    assert f'filename="{TEMPLATE_NAME}.{extension}"' in response.headers["content-disposition"]
    assert response.headers["content-disposition"].startswith("attachment")
    assert response.headers["x-content-type-options"] == "nosniff"
    assert response.headers["cache-control"] == "no-store"
    assert len(response.content) > 100


async def test_the_template_needs_a_token_and_a_known_format(tenants: Tenants) -> None:
    http = tenants.api.http
    assert (await http.get(f"{URL}/template")).status_code == 401
    bad = await http.get(f"{URL}/template?format=exe", headers=bearer(tenants.a.owner_token))
    assert bad.status_code == 422


async def test_the_csv_template_has_the_columns_the_portal_shows(tenants: Tenants) -> None:
    response = await tenants.api.http.get(
        f"{URL}/template?format=csv", headers=bearer(tenants.a.owner_token)
    )
    first_line = response.content.decode("utf-8-sig").splitlines()[0]
    assert first_line == ",".join(IMPORT_COLUMNS)


@pytest.mark.parametrize("fmt", ["csv", "xlsx"])
async def test_the_untouched_template_is_a_clean_report_and_then_imports(
    tenants: Tenants, session: AsyncSession, fmt: str
) -> None:
    vendor_id = tenants.a.vendor.id
    template = await tenants.api.http.get(
        f"{URL}/template?format={fmt}", headers=bearer(tenants.a.owner_token)
    )
    media = CSV if fmt == "csv" else XLSX

    checked = await upload(
        tenants, tenants.a, template.content, content_type=media, mode="validate"
    )
    assert summary(checked) == {
        "products": 2,
        "created": 0,
        "unchanged": 0,
        "valid": 2,
        "rejected": 0,
        "rows_read": 2,
        "rows_with_errors": 0,
    }
    assert checked.json()["committed"] is False
    assert await count(session, Product, vendor_id) == 0

    imported = await upload(tenants, tenants.a, template.content, content_type=media)
    assert summary(imported)["created"] == 2 and imported.json()["committed"] is True
    assert await count(session, Product, vendor_id) == 2
    assert await count(session, ProductVariant, vendor_id) == 7


# --- Creating ----------------------------------------------------------------------------


async def test_a_row_becomes_a_complete_draft_with_codes_the_server_made(
    tenants: Tenants,
) -> None:
    response = await upload(tenants, tenants.a, product_csv([product_row()]))
    (made,) = response.json()["products"]
    assert (made["status"], made["rows"], made["title"]) == (
        "created",
        [2],
        "Relaxed Linen Shirt",
    )
    detail = (
        await tenants.api.http.get(
            f"/v1/vendor/products/{made['product_id']}", headers=bearer(tenants.a.owner_token)
        )
    ).json()
    assert detail["status"] == "draft" and detail["sku"] == made["sku"]
    assert made["sku"].startswith("P-")
    working = detail["working"]
    assert (working["title"], working["gender"], working["category"], working["fabric"]) == (
        "Relaxed Linen Shirt",
        "men",
        "shirts",
        "100% linen",
    )
    assert (working["main_colour"], working["other_colours"], working["images"]) == (
        "Beige",
        ["White"],
        [],
    )
    assert sorted(
        (v["sku"], v["size"], v["stock"], v["price_paise"], v["mrp_paise"])
        for v in working["variants"]
    ) == sorted(
        (f"{made['sku']}-{size}", size, stock, 189_900, 249_900)
        for size, stock in [("S", 4), ("M", 6), ("L", 3), ("XL", 0)]
    )


async def test_one_wrong_row_makes_nothing_of_that_product_and_names_row_and_column(
    tenants: Tenants, session: AsyncSession
) -> None:
    vendor_id = tenants.a.vendor.id
    rows = [
        product_row(product_name="Good one"),
        product_row(product_name="Bad sizes", sizes_stock="S:5, M:0, L"),
        product_row(product_name="Good two"),
    ]
    response = await upload(tenants, tenants.a, product_csv(rows))
    assert summary(response) == {
        "products": 3,
        "created": 2,
        "unchanged": 0,
        "valid": 0,
        "rejected": 1,
        "rows_read": 3,
        "rows_with_errors": 1,
    }
    assert errors(response) == [(3, "sizes_stock", "invalid_value")]
    assert 'Could not read "L"' in response.json()["errors"][0]["message"]
    assert [(p["status"], p["rows"], p["sku"] == "") for p in response.json()["products"]] == [
        ("created", [2], False),
        ("rejected", [3], True),
        ("created", [4], False),
    ]
    assert await titles(tenants, tenants.a) == ["Good one", "Good two"]
    assert await count(session, ProductVariant, vendor_id) == 8


async def test_validate_writes_nothing(tenants: Tenants, session: AsyncSession) -> None:
    vendor_id = tenants.a.vendor.id
    response = await upload(tenants, tenants.a, product_csv(two_products()), mode="validate")
    assert summary(response)["valid"] == 2 and response.json()["committed"] is False
    assert await count(session, Product, vendor_id) == 0
    assert summary(await upload(tenants, tenants.a, product_csv(two_products())))["created"] == 2


async def test_all_or_nothing(tenants: Tenants, session: AsyncSession) -> None:
    vendor_id = tenants.a.vendor.id
    rows = [product_row(), product_row(product_name="Bad", selling_price="x")]
    response = await upload(tenants, tenants.a, product_csv(rows), mode="all_or_nothing")
    assert response.json()["committed"] is False
    assert summary(response)["valid"] == 1 and summary(response)["rejected"] == 1
    assert await count(session, Product, vendor_id) == 0
    clean = await upload(tenants, tenants.a, product_csv(two_products()), mode="all_or_nothing")
    assert clean.json()["committed"] is True and summary(clean)["created"] == 2


async def test_an_unknown_mode_is_a_422(tenants: Tenants) -> None:
    response = await upload(tenants, tenants.a, product_csv([product_row()]), mode="overwrite")
    assert response.status_code == 422


@pytest.mark.parametrize(
    "options",
    [{"delimiter": ";", "bom": True}, {"delimiter": "\t"}, {"bom": True}],
    ids=["semicolons-bom", "tabs", "bom"],
)
async def test_the_ways_excel_saves_a_csv(tenants: Tenants, options: dict[str, Any]) -> None:
    row = product_row(product_name="लिनन कमीज़")
    response = await upload(tenants, tenants.a, product_csv([row], **options))
    assert summary(response)["created"] == 1
    assert await titles(tenants, tenants.a) == ["लिनन कमीज़"]


async def test_column_names_may_be_typed_as_the_screen_shows_them(tenants: Tenants) -> None:
    header = [
        "Product name",
        "Gender",
        "Product type",
        "Main colour",
        "Other colours (optional)",
        "Selling price",
        "Sizes_Stock",
        "Description",
        "Material",
        "MRP (optional)",
    ]
    data = product_csv([product_row()], header=header)
    response = await upload(tenants, tenants.a, data, mode="validate")
    assert summary(response)["valid"] == 1 and response.json()["ignored_columns"] == []


async def test_a_file_that_is_not_utf8_says_how_to_save_it(tenants: Tenants) -> None:
    data = product_csv([product_row(product_name="Caf\u00e9")]).replace(b"\xc3\xa9", b"\xe9")
    response = await upload(tenants, tenants.a, data)
    assert response.status_code == 422
    assert "UTF-8" in response.json()["error"]["message"]


async def test_a_file_with_only_the_column_names_is_refused(tenants: Tenants) -> None:
    response = await upload(tenants, tenants.a, product_csv([]))
    assert response.status_code == 422
    error = response.json()["error"]
    assert error["code"] == "invalid_file" and "no products" in error["message"]


async def test_the_old_columns_are_refused_with_the_new_template_named(
    tenants: Tenants, session: AsyncSession
) -> None:
    vendor_id = tenants.a.vendor.id
    response = await upload(tenants, tenants.a, csv_bytes([good_row()]))
    assert response.status_code == 422
    error = response.json()["error"]
    assert error["code"] == "missing_columns"
    assert "old template" in error["message"]
    assert ", ".join(IMPORT_COLUMNS) in error["message"]
    assert await count(session, Product, vendor_id) == 0


async def test_missing_columns_are_named_in_the_templates_order(tenants: Tenants) -> None:
    columns = [c for c in IMPORT_COLUMNS if c not in {"material", "gender"}]
    response = await upload(tenants, tenants.a, product_csv([product_row()], columns=columns))
    assert response.status_code == 422
    assert response.json()["error"]["code"] == "missing_columns"
    assert response.json()["error"]["message"] == "The file has no column named gender, material"


async def test_unknown_columns_are_ignored_and_listed(tenants: Tenants) -> None:
    data = product_csv(
        [{**product_row(), "notes": "=HYPERLINK(1)", "\u0930\u0902\u0917": "x"}],
        columns=[*IMPORT_COLUMNS, "notes", "\u0930\u0902\u0917"],
    )
    response = await upload(tenants, tenants.a, data, mode="validate")
    assert summary(response)["valid"] == 1
    assert response.json()["ignored_columns"] == ["notes", "\u0930\u0902\u0917"]


# --- Products that already exist ---------------------------------------------------------


async def test_the_same_file_again_creates_nothing_new(
    tenants: Tenants, session: AsyncSession
) -> None:
    vendor_id = tenants.a.vendor.id
    first = await upload(tenants, tenants.a, product_csv(two_products()))
    ids = [p["product_id"] for p in first.json()["products"]]
    for mode in ("import", "validate", "all_or_nothing"):
        again = await upload(tenants, tenants.a, product_csv(two_products()), mode=mode)
        assert summary(again)["created"] == 0 and summary(again)["unchanged"] == 2
        assert again.json()["committed"] is False
        assert [p["product_id"] for p in again.json()["products"]] == ids
    assert await count(session, Product, vendor_id) == 2
    assert await count(session, ProductVariant, vendor_id) == 6


async def test_a_name_already_in_use_leaves_that_product_as_it_is(
    tenants: Tenants, session: AsyncSession
) -> None:
    vendor_id = tenants.a.vendor.id
    await upload(tenants, tenants.a, product_csv([product_row()]))
    changed = product_row(product_name=" relaxed  linen SHIRT", selling_price="99", mrp="")
    response = await upload(tenants, tenants.a, product_xlsx([changed]), content_type=XLSX)
    assert summary(response)["unchanged"] == 1 and response.json()["errors"] == []
    assert await count(session, Product, vendor_id) == 1
    assert await titles(tenants, tenants.a) == ["Relaxed Linen Shirt"]


async def test_an_archived_products_name_can_be_used_again(
    tenants: Tenants, session: AsyncSession
) -> None:
    first = await upload(tenants, tenants.a, product_csv([product_row()]))
    product_id = first.json()["products"][0]["product_id"]
    await session.execute(
        Product.__table__.update()  # type: ignore[attr-defined]
        .where(Product.id == uuid.UUID(product_id))
        .values(status="archived")
    )
    await session.commit()
    again = await upload(tenants, tenants.a, product_csv([product_row()]))
    assert summary(again)["created"] == 1


async def test_two_vendors_can_import_the_same_names(
    tenants: Tenants, session: AsyncSession
) -> None:
    a_id, b_id = tenants.a.vendor.id, tenants.b.vendor.id
    data = product_csv(two_products())
    assert summary(await upload(tenants, tenants.a, data))["created"] == 2
    theirs = await upload(tenants, tenants.b, data)
    assert summary(theirs)["created"] == 2 and summary(theirs)["unchanged"] == 0
    assert await count(session, Product, a_id) == await count(session, Product, b_id) == 2


async def test_a_full_file_of_a_thousand_products_imports(
    tenants: Tenants, session: AsyncSession
) -> None:
    vendor_id = tenants.a.vendor.id
    data = product_csv([product_row(product_name=f"Shirt {i}") for i in range(1000)])
    started = time.perf_counter()
    response = await upload(tenants, tenants.a, data)
    print(f"1000 rows imported in {time.perf_counter() - started:.1f}s")  # noqa: T201
    assert summary(response)["created"] == 1000
    assert await count(session, ProductVariant, vendor_id) == 4000
    again = await upload(tenants, tenants.a, data)
    assert summary(again)["unchanged"] == 1000


# --- Failures while writing --------------------------------------------------------------


class FlakyProducts(ProductService):
    """A products service that fails for one SKU, as if another request had just taken it."""

    def __init__(self, failure: Callable[[], Exception]) -> None:
        super().__init__()
        self._failure = failure

    async def stage_create(
        self, db: Any, vendor: Any, user_id: Any, sku: str | None, content: ProductContent
    ) -> Any:
        if content.title == "FLAKY":
            raise self._failure()
        return await super().stage_create(db, vendor, user_id, sku, content)


def flaky_import(tenants: Tenants, failure: Callable[[], Exception]) -> None:
    settings: Settings = tenants.api.app.state.settings
    tenants.api.app.state.product_import = ProductImportService(settings, FlakyProducts(failure))


def clash() -> Exception:
    return IntegrityError(
        "INSERT", {}, Exception('violates unique constraint "uq_products_vendor_id_sku_key"')
    )


def taken() -> Exception:
    return ApiError(409, "sku_taken", "You already use this SKU")


def three_rows() -> bytes:
    return product_csv([product_row(product_name=n) for n in ("FIRST", "FLAKY", "LAST")])


@pytest.mark.parametrize("failure", [clash, taken])
async def test_a_product_that_fails_to_save_is_reported_and_the_others_still_import(
    tenants: Tenants, session: AsyncSession, failure: Callable[[], Exception]
) -> None:
    vendor_id = tenants.a.vendor.id
    flaky_import(tenants, failure)
    response = await upload(tenants, tenants.a, three_rows())
    assert summary(response)["created"] == 2 and summary(response)["rejected"] == 1
    assert errors(response) == [(3, None, "sku_taken")]
    assert response.json()["committed"] is True
    assert await titles(tenants, tenants.a) == ["FIRST", "LAST"]
    assert await count(session, ProductVariant, vendor_id) == 8


async def test_all_or_nothing_undoes_everything_if_a_product_fails_to_save(
    tenants: Tenants, session: AsyncSession
) -> None:
    vendor_id = tenants.a.vendor.id
    flaky_import(tenants, clash)
    response = await upload(tenants, tenants.a, three_rows(), mode="all_or_nothing")
    assert response.json()["committed"] is False
    assert summary(response)["created"] == 0
    assert errors(response) == [(3, None, "sku_taken")]
    assert all(p["product_id"] is None for p in response.json()["products"])
    assert await count(session, Product, vendor_id) == 0


# --- Files that must not be imported -----------------------------------------------------


@pytest.mark.parametrize("content_type", [None, "application/json", "image/png", "text/html"])
async def test_something_that_is_not_a_spreadsheet_is_a_415(
    tenants: Tenants, content_type: str | None
) -> None:
    response = await upload(
        tenants, tenants.a, product_csv([product_row()]), content_type=content_type
    )
    assert response.status_code == 415
    assert response.json()["error"]["code"] == "unsupported_file_type"


async def test_an_empty_body_is_a_422(tenants: Tenants) -> None:
    response = await upload(tenants, tenants.a, b"")
    assert response.status_code == 422
    assert response.json()["error"]["code"] == "invalid_file"


@pytest.mark.parametrize(
    "data",
    [bytes(range(256)) * 20, b"PK\x03\x04 not really", b"\x00" * 100, b'a,b\n"unterminated\n'],
)
async def test_junk_is_a_422_that_says_nothing_about_the_server(
    tenants: Tenants, data: bytes
) -> None:
    for content_type in (CSV, XLSX, "application/octet-stream"):
        response = await upload(tenants, tenants.a, data, content_type=content_type)
        assert response.status_code == 422
        text = response.text
        assert "Traceback" not in text and "openpyxl" not in text and "site-packages" not in text


async def test_a_file_over_the_size_limit_is_a_413_by_its_declared_length(
    tenants: Tenants, override: Callable[..., Settings]
) -> None:
    tenants.api.app.state.settings = override(
        tenants.api.app.state.settings, import_max_bytes=2_000
    )
    response = await upload(tenants, tenants.a, b"x" * 2_001)
    assert response.status_code == 413
    assert response.json()["error"]["code"] == "file_too_large"


async def test_a_body_that_does_not_declare_its_length_is_cut_off_while_it_streams(
    tenants: Tenants, override: Callable[..., Settings], monkeypatch: pytest.MonkeyPatch
) -> None:
    tenants.api.app.state.settings = override(
        tenants.api.app.state.settings, import_max_bytes=2_000
    )
    sent = read_by_route = 0
    hang_up = BodyLimitMiddleware._hang_up

    async def chunks() -> AsyncIterator[bytes]:
        nonlocal sent
        for _ in range(200):
            sent += 100
            yield b"x" * 100

    async def after_the_answer(*args: Any) -> None:
        nonlocal read_by_route
        read_by_route = sent
        await hang_up(*args)  # drops what still arrives

    monkeypatch.setattr(BodyLimitMiddleware, "_hang_up", after_the_answer)
    response = await upload(tenants, tenants.a, chunks())
    assert response.status_code == 413
    assert 0 < read_by_route < 20_000  # it stopped reading long before the end
    assert response.headers["connection"] == "close"


async def test_a_file_with_too_many_rows_is_a_422(
    tenants: Tenants, override: Callable[..., Settings]
) -> None:
    small = override(tenants.api.app.state.settings, import_max_rows=3)
    tenants.api.app.state.product_import = ProductImportService(
        small, tenants.api.app.state.products
    )
    rows = [product_row(product_name=f"S{i}") for i in range(4)]
    response = await upload(tenants, tenants.a, product_csv(rows))
    assert response.status_code == 422
    assert response.json()["error"]["code"] == "too_many_rows"
    assert (
        await upload(tenants, tenants.a, product_csv(rows[:3]), mode="validate")
    ).status_code == 200


async def test_a_workbook_with_macros_is_a_422(tenants: Tenants) -> None:
    book = with_parts(product_xlsx([product_row()]), {"xl/vbaProject.bin": b"MZ"})
    response = await upload(tenants, tenants.a, book, content_type=XLSX)
    assert response.status_code == 422
    assert "macros" in response.json()["error"]["message"]


async def test_a_zip_bomb_is_a_422(tenants: Tenants) -> None:
    book = with_parts(product_xlsx([product_row()]), {"xl/media/bomb.bin": bytes(3 * 1024 * 1024)})
    assert len(book) < 100_000  # small on the wire, huge unpacked
    response = await upload(tenants, tenants.a, book, content_type=XLSX)
    assert response.status_code == 422


@pytest.mark.parametrize("strings", [3_000_000, 400_000])
async def test_a_small_workbook_of_millions_of_tiny_strings_is_a_quick_422(
    tenants: Tenants, strings: int
) -> None:
    # Within the upload limit, the unpacked total and the ratio, and openpyxl spent minutes on
    # it: three million strings are refused by the size of their part, fewer by their number.
    book = bloated_strings(strings)
    assert len(book) < tenants.api.app.state.settings.import_max_bytes
    started = time.perf_counter()
    response = await upload(tenants, tenants.a, book, content_type=XLSX, mode="validate")
    assert response.status_code == 422
    assert response.json()["error"]["code"] == "invalid_file"
    # Seconds, not the minutes it took: a busy CI machine needs more than one.
    assert time.perf_counter() - started < 5.0


async def test_a_formula_cell_rejects_its_product_and_runs_nothing(
    tenants: Tenants,
) -> None:
    rows = [product_row(product_name="FORMULA"), product_row(product_name="PLAIN")]
    formulas = {(2, "description"): '=HYPERLINK("http://evil.example","x")'}
    book = product_xlsx(rows, formulas=formulas)
    response = await upload(tenants, tenants.a, book, content_type=XLSX)
    assert errors(response) == [(2, "description", "formula")]
    assert "evil.example" not in response.text  # the cell's content is not echoed
    assert await titles(tenants, tenants.a) == ["PLAIN"]


async def test_a_long_error_list_is_cut_and_says_so(tenants: Tenants) -> None:
    rows = [product_row(product_name="", selling_price="x", mrp="") for _ in range(300)]
    response = await upload(tenants, tenants.a, product_csv(rows), mode="validate")
    body = response.json()
    assert len(body["errors"]) == 500 and body["errors_truncated"] is True
    assert {e["row"] for e in body["errors"]} == set(range(2, 302))
    assert body["summary"]["rows_with_errors"] == 300
    assert body["summary"]["rejected"] == 300


# --- Access and limits -------------------------------------------------------------------


async def test_the_import_needs_a_vendor_token(tenants: Tenants) -> None:
    data = product_csv([product_row()])
    anonymous = await tenants.api.http.post(URL, content=data, headers={"Content-Type": CSV})
    assert anonymous.status_code == 401
    admin = await upload(tenants, tenants.a, data, token=tenants.admin_token)
    assert admin.status_code == 401


async def test_a_staff_member_can_import_too(tenants: Tenants) -> None:
    response = await upload(
        tenants, tenants.a, product_csv([product_row()]), token=tenants.a.staff_token
    )
    assert summary(response)["created"] == 1


async def test_imports_are_limited_per_vendor(
    tenants: Tenants, override: Callable[..., Settings]
) -> None:
    tenants.api.app.state.settings = override(
        tenants.api.app.state.settings, rate_limit_bulk_import_vendor="2/60"
    )
    data = product_csv([product_row()])
    assert (await upload(tenants, tenants.a, data, mode="validate")).status_code == 200
    assert (await upload(tenants, tenants.a, data, mode="validate")).status_code == 200
    limited = await upload(tenants, tenants.a, data, mode="validate")
    assert limited.status_code == 429
    assert "retry-after" in limited.headers
    assert (await upload(tenants, tenants.b, data, mode="validate")).status_code == 200
