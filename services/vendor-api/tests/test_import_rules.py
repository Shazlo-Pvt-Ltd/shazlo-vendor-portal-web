"""The import's columns and rules: one row is one product, in the words the portal's wizard shows.
No database, no HTTP. The expected messages are the portal's (`src/copy/catalog.ts`)."""

import time
from datetime import time as clock_time
from typing import Any

import pytest
from import_files import IMPORT_COLUMNS, product_csv, product_row, product_xlsx

from vendor_api.services.import_sheet import read_sheet
from vendor_api.services.import_template import csv_template, xlsx_template
from vendor_api.services.product_import import COLUMNS, REQUIRED, ImportRow, check_rows


def check(data: bytes) -> list[ImportRow]:
    return check_rows(read_sheet(data, max_rows=100, known=COLUMNS, required=REQUIRED).rows)


def one(**changes: Any) -> ImportRow:
    (row,) = check(product_csv([product_row(**changes)]))
    return row


def found(row: ImportRow) -> list[tuple[str | None, str, str]]:
    return [(e.column, e.code, e.message) for e in row.errors]


def test_the_columns_are_the_requirements_pdfs_in_order() -> None:
    assert COLUMNS == IMPORT_COLUMNS
    assert set(COLUMNS) - set(REQUIRED) == {"other_colours", "mrp"}


def test_a_good_row_is_one_product_with_a_size_each_and_server_made_codes() -> None:
    row = one()
    assert row.errors == [] and row.content is not None
    content = row.content
    assert (content.title, content.gender, content.category) == (
        "Relaxed Linen Shirt",
        "men",
        "shirts",
    )
    assert (content.fabric, content.description) == ("100% linen", "Relaxed shirt in washed linen.")
    assert (content.main_colour, content.other_colours) == ("Beige", ["White"])
    assert content.images == [] and content.returnable is False
    assert [(v.sku, v.size, v.color, v.stock) for v in content.variants] == [
        (None, "S", "", 4),
        (None, "M", "", 6),
        (None, "L", "", 3),
        (None, "XL", "", 0),
    ]
    assert {(v.price_paise, v.mrp_paise, v.is_active) for v in content.variants} == {
        (189_900, 249_900, True)
    }


def test_the_optional_columns_may_be_empty_or_missing() -> None:
    row = one(other_colours="", mrp="")
    assert row.content is not None
    assert row.content.other_colours == [] and row.content.variants[0].mrp_paise is None
    columns = [c for c in IMPORT_COLUMNS if c not in {"other_colours", "mrp"}]
    (row,) = check(product_csv([product_row()], columns=columns))
    assert row.errors == []


def test_every_empty_required_cell_is_named() -> None:
    blank = dict.fromkeys(IMPORT_COLUMNS, "")
    assert found(one(**{**blank, "other_colours": "Red"})) == [
        ("product_name", "required", "Required. Add a product name."),
        ("gender", "required", "Required. Add the gender."),
        ("product_type", "required", "Required. Add the product type."),
        ("main_colour", "required", "Required. Add the main colour."),
        ("selling_price", "required", "Required. Add the selling price."),
        (
            "sizes_stock",
            "invalid_value",
            "Required. Write each size and its stock, like S:4, M:6, L:3.",
        ),
        ("description", "required", "Required. Add the description."),
        ("material", "required", "Required. Add the material."),
    ]


@pytest.mark.parametrize(
    ("text", "stored"),
    [
        ("Women", "women"),
        ("ladies", "women"),
        ("Men's", "men"),
        ("GENTS", "men"),
        ("Unisex", "unisex"),
        ("both", "unisex"),
    ],
)
def test_gender_words(text: str, stored: str) -> None:
    row = one(gender=text)
    assert row.content is not None and row.content.gender == stored


def test_a_gender_that_is_not_listed() -> None:
    assert found(one(gender="kids")) == [
        (
            "gender",
            "invalid_value",
            '"kids" is not a gender we list. Use Women, Men or Unisex.',
        )
    ]


@pytest.mark.parametrize(
    ("text", "stored"),
    [
        ("Shirts", "shirts"),
        ("shirt", "shirts"),
        ("T shirt", "t-shirts"),
        ("tees", "t-shirts"),
        ("co-ord set", "co-ords"),
        ("KURTA", "kurtas"),
        ("saree", "sarees"),
        ("Nehru Jacket", "jackets"),
        ("pants", "trousers"),
        ("dresses", "dresses"),
    ],
)
def test_product_type_words(text: str, stored: str) -> None:
    row = one(product_type=text)
    assert row.content is not None and row.content.category == stored


def test_a_product_type_that_is_not_listed_suggests_the_closest() -> None:
    assert found(one(product_type="Silk saree blouse piece"))[0][2] == (
        '"Silk saree blouse piece" is not a product type we list. Closest match: Sarees.'
    )
    assert found(one(product_type="Shawls & wraps")) == [
        (
            "product_type",
            "invalid_value",
            '"Shawls & wraps" is not a product type we list. Closest match: Stoles.',
        )
    ]
    assert found(one(product_type="Gadget"))[0][2] == '"Gadget" is not a product type we list.'


def test_colours_are_any_name_or_hex_code() -> None:
    row = one(main_colour="  rust   orange ", other_colours="off white; #a50")
    assert row.content is not None
    assert row.content.main_colour == "rust orange"
    assert row.content.other_colours == ["off white", "#AA5500"]
    assert one(main_colour="indigo").content.main_colour == "Indigo"  # type: ignore[union-attr]


@pytest.mark.parametrize(
    ("changes", "expected"),
    [
        (
            {"main_colour": "#12"},
            (
                "main_colour",
                "invalid_value",
                'Could not read "#12" as a colour. Enter a hex code as # and 6 digits or letters '
                "A to F, like #A4502B.",
            ),
        ),
        (
            {"main_colour": "x" * 33},
            (
                "main_colour",
                "invalid_value",
                f'Could not read "{"x" * 33}" as a colour. Keep the colour name to 32 characters.',
            ),
        ),
        (
            {"other_colours": "White, 123"},
            (
                "other_colours",
                "invalid_value",
                'Could not read "123" as a colour. Enter a colour name, like Rust orange, or a '
                "hex code.",
            ),
        ),
        (
            {"other_colours": "White, Red, Blue"},
            ("other_colours", "too_many", "Add up to 2 other colours, separated by commas."),
        ),
        (
            {"other_colours": "beige"},
            (
                "other_colours",
                "invalid_value",
                "Other colours should be different from the main colour and from each other.",
            ),
        ),
    ],
)
def test_colour_problems(changes: dict[str, str], expected: tuple[str, str, str]) -> None:
    assert found(one(**changes)) == [expected]


@pytest.mark.parametrize(
    ("text", "paise"),
    [
        ("999", 99_900),
        ("999.5", 99_950),
        ("0.99", 99),
        ("1299.00", 129_900),
        ("9999999", 999_999_900),
    ],
)
def test_prices_are_rupees_read_as_exact_paise(text: str, paise: int) -> None:
    row = one(selling_price=text, mrp="")
    assert row.content is not None and row.content.variants[0].price_paise == paise


@pytest.mark.parametrize(
    "text",
    [
        "0",
        "1,299",
        "₹1299",
        "Rs 500",
        "1,299/-",
        "500.999",
        "1e3",
        "-5",
        "+5",
        "abc",
        "12.",
        "12345678",
    ],
)
def test_prices_that_are_not_a_plain_amount(text: str) -> None:
    assert found(one(selling_price=text, mrp="")) == [
        ("selling_price", "invalid_number", f'Must be a number above 0, like 1299. Found "{text}".')
    ]


def test_mrp_is_checked_like_the_price_and_may_not_be_below_it() -> None:
    assert found(one(mrp="₹2,499")) == [
        ("mrp", "invalid_number", 'Must be a number above 0, like 1299. Found "₹2,499".')
    ]
    assert found(one(mrp="100")) == [
        ("mrp", "invalid_value", "The MRP must be at least the selling price.")
    ]
    assert one(mrp="1899").errors == []


def test_sizes_are_read_however_they_are_typed() -> None:
    row = one(sizes_stock="2xl=1; free size - 2, s : 3, 30:4,XXXL:0")
    assert row.content is not None
    assert [(v.size, v.stock) for v in row.content.variants] == [
        ("S", 3),
        ("XXL", 1),
        ("3XL", 0),
        ("One size", 2),
        ("30", 4),
    ]


@pytest.mark.parametrize(
    ("text", "message"),
    [
        ("S:5, M:0, L", 'Could not read "L". Write each size and its stock, like S:4, M:6, L:3.'),
        ("M 6", 'Could not read "M 6". Write each size and its stock, like S:4, M:6, L:3.'),
        (
            "S:123456",
            'Could not read "S:123456". Write each size and its stock, like S:4, M:6, L:3.',
        ),
        ("S:४", 'Could not read "S:४". Write each size and its stock, like S:4, M:6, L:3.'),
        (
            "Big:4",
            '"Big" is not a size we list. Use XS to 3XL, One size, or a waist size from 26 to 40.',
        ),
        (
            "42:4",
            '"42" is not a size we list. Use XS to 3XL, One size, or a waist size from 26 to 40.',
        ),
        ("S:1, s:2", "S is listed twice. Write each size once."),
        (",;", "Required. Write each size and its stock, like S:4, M:6, L:3."),
    ],
)
def test_size_problems(text: str, message: str) -> None:
    assert found(one(sizes_stock=text)) == [("sizes_stock", "invalid_value", message)]


@pytest.mark.parametrize(
    ("column", "value", "message"),
    [
        ("product_name", "x" * 201, "Keep the product name under 200 characters."),
        ("description", "x" * 4001, "Keep the description under 4,000 characters."),
        ("material", "x" * 81, "Keep the material under 80 characters."),
    ],
)
def test_long_text_is_named(column: str, value: str, message: str) -> None:
    assert found(one(**{column: value})) == [(column, "invalid_value", message)]


def test_hindi_text_is_kept() -> None:
    row = one(product_name="लिनन कमीज़", description="धुला हुआ लिनन।\nठंडे पानी में धोएँ।", material="सूती")
    assert row.content is not None
    assert (row.content.title, row.content.fabric) == ("लिनन कमीज़", "सूती")


@pytest.mark.parametrize("column", IMPORT_COLUMNS)
def test_formula_like_text_is_refused_in_every_column(column: str) -> None:
    row = one(**{column: "@SUM(1+1)"})
    assert row.content is None
    assert [(e.column, e.code) for e in row.errors] == [(column, "formula_like")]


def test_a_real_formula_is_refused_and_not_echoed() -> None:
    book = product_xlsx(
        [product_row()], formulas={(2, "product_name"): '=HYPERLINK("http://evil","x")'}
    )
    (row,) = check(book)
    assert [(e.column, e.code) for e in row.errors] == [("product_name", "formula")]
    assert "evil" not in str(row.errors) and row.name == ""


def test_numbers_from_excel_are_read() -> None:
    (row,) = check(product_xlsx([product_row(selling_price=1899, mrp=2499.5)]))
    assert row.content is not None
    assert (row.content.variants[0].price_paise, row.content.variants[0].mrp_paise) == (
        189_900,
        249_950,
    )


def test_a_message_never_echoes_a_huge_cell() -> None:
    (error,) = one(selling_price="9" * 4000, mrp="").errors
    assert len(error.message) < 200


def test_a_name_on_two_rows_is_an_error_on_the_later_one() -> None:
    rows = check(
        product_csv(
            [
                product_row(),
                product_row(product_name="Other"),
                product_row(product_name="  relaxed   LINEN shirt "),
            ]
        )
    )
    assert [r.errors == [] for r in rows] == [True, True, False]
    assert found(rows[2]) == [
        (
            "product_name",
            "duplicate_product",
            "This product name is also on row 2. Use one row per product, with all its sizes in "
            "Sizes and stock.",
        )
    ]


@pytest.mark.parametrize("make_template", [csv_template, xlsx_template])
def test_the_untouched_template_is_clean(make_template: Any) -> None:
    sheet = read_sheet(make_template(), max_rows=100, known=COLUMNS, required=REQUIRED)
    assert sheet.ignored_columns == []
    rows = check_rows(sheet.rows)
    assert [r.name for r in rows] == ["Relaxed Linen Shirt", "Linen Wide-Leg Trousers"]
    assert [r.errors for r in rows] == [[], []]


def test_a_cell_excel_turned_into_a_time_says_how_to_type_it() -> None:
    (row,) = check(product_xlsx([product_row(sizes_stock=clock_time(4, 3))]))
    assert found(row) == [
        (
            "sizes_stock",
            "invalid_text",
            "Excel read this cell as a date or time. Type it as text, like S:4, M:6, L:3.",
        )
    ]


def test_a_name_over_two_lines_is_refused_on_its_column() -> None:
    assert [(e.column, e.code) for e in one(product_name="Two\nlines").errors] == [
        ("product_name", "invalid_value")
    ]


def test_an_invisible_name_is_refused() -> None:
    assert [e.column for e in one(product_name="\u200d\u200d").errors] == ["product_name"]


@pytest.mark.parametrize(
    ("changes", "column"),
    [
        ({"sizes_stock": "a" + " " * 4990 + "b"}, "sizes_stock"),
        ({"sizes_stock": "a" + " " * 2495 + ":" + " " * 2495 + "b"}, "sizes_stock"),
        ({"product_type": "a " * 2499 + "a"}, "product_type"),
        ({"other_colours": "a," * 2499 + "a"}, "other_colours"),
    ],
    ids=["spaces", "spaces-around-a-colon", "many-words", "many-colours"],
)
def test_a_file_of_long_awkward_cells_is_checked_at_once(
    changes: dict[str, str], column: str
) -> None:
    rows = [product_row(product_name=f"Shirt {n}", **changes) for n in range(300)]
    sheet = read_sheet(product_csv(rows), max_rows=1000, known=COLUMNS, required=REQUIRED)
    started = time.perf_counter()
    checked = check_rows(sheet.rows)
    # A few hundredths of a second; tens of seconds when a cell costs its length squared.
    assert time.perf_counter() - started < 3.0
    assert {error.column for row in checked for error in row.errors} == {column}


def test_wide_spacing_in_sizes_is_read_and_quoted_with_single_spaces() -> None:
    row = one(sizes_stock="  One    size  :   2 ,\n S  :  1")
    assert row.content is not None
    assert [(v.size, v.stock) for v in row.content.variants] == [("S", 1), ("One size", 2)]
    ((_, _, message),) = found(one(sizes_stock="M     6"))
    assert message.startswith('Could not read "M 6".')
