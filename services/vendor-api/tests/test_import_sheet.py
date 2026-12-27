"""The import's file reading, cell reading and validation: no database, no HTTP.

Reading is where a hostile upload meets the code, so this covers the bad files as well as the
good ones: binary junk, zip bombs, macros, XML entity tricks, formulas, huge files.
"""

import io
import posixpath
import random
import re
import time
import zipfile
from datetime import UTC, date, datetime, timedelta
from decimal import Decimal
from typing import Any

import openpyxl
import openpyxl.xml
import pytest
from import_files import (
    MAIN_NS,
    SHEET_COLUMNS,
    bloated_strings,
    bloated_stylesheet,
    csv_bytes,
    formatted_sheet,
    good_row,
    shared_string_book,
    wide_row_sheet,
    with_parts,
    with_shared_strings,
    with_stated_size,
    xlsx_bytes,
)
from openpyxl.chart import BarChart, Reference
from openpyxl.xml.constants import REL_NS

from vendor_api.core.errors import ApiError
from vendor_api.services import import_sheet
from vendor_api.services.import_sheet import Cell, read_sheet
from vendor_api.services.product_import import CellError, read_text

COLUMNS = SHEET_COLUMNS
SHEET = "xl/worksheets/sheet1.xml"
REQUIRED = ("sku", "title", "category", "gender", "variant_sku", "price")


def read(data: bytes, max_rows: int = 100) -> import_sheet.Sheet:
    return read_sheet(data, max_rows=max_rows, known=COLUMNS, required=REQUIRED)


def refused(data: bytes, code: str, max_rows: int = 100) -> ApiError:
    with pytest.raises(ApiError) as caught:
        read(data, max_rows)
    assert caught.value.code == code
    assert caught.value.status_code == 422
    return caught.value


# --- CSV ---------------------------------------------------------------------------------


def test_a_csv_is_read_into_rows_keyed_by_column() -> None:
    sheet = read(csv_bytes([good_row(), good_row(sku="SCARF", variant_sku="S-1")]))
    assert sheet.format == "csv"
    assert [row.number for row in sheet.rows] == [2, 3]
    assert sheet.rows[0].cells["title"].value == "Block-print kurta"
    assert sheet.rows[1].cells["sku"].value == "SCARF"
    assert sheet.ignored_columns == []


def test_a_header_only_file_is_refused() -> None:
    with pytest.raises(ApiError) as refused:
        read(csv_bytes([]))
    assert (refused.value.status_code, refused.value.code) == (422, "invalid_file")
    assert "no products" in refused.value.message


def test_the_byte_order_mark_excel_adds_is_ignored() -> None:
    assert read(csv_bytes([good_row()], bom=True)).rows[0].cells["sku"].value == "KURTA-001"


@pytest.mark.parametrize("delimiter", [";", "\t"])
def test_semicolon_and_tab_separated_files_are_read(delimiter: str) -> None:
    sheet = read(csv_bytes([good_row()], delimiter=delimiter))
    assert sheet.rows[0].cells["variant_sku"].value == "KURTA-001-M"


def test_column_names_ignore_case_spaces_and_dashes() -> None:
    header = [name.replace("_", " ").title() for name in COLUMNS]
    header[COLUMNS.index("variant_sku")] = "variant-sku"
    sheet = read(csv_bytes([good_row()], header=header))
    assert sheet.rows[0].cells["variant_sku"].value == "KURTA-001-M"
    assert sheet.rows[0].cells["return_window_days"].value == "7"


def test_unknown_columns_are_listed_and_never_read() -> None:
    data = csv_bytes(
        [{**good_row(), "notes": "=HYPERLINK(1)", "Internal ID": "9"}],
        columns=[*COLUMNS, "notes", "Internal ID"],
    )
    sheet = read(data)
    assert sheet.ignored_columns == ["notes", "Internal ID"]
    assert set(sheet.rows[0].cells) == set(COLUMNS)


def test_blank_rows_are_skipped_but_row_numbers_stay_the_spreadsheets() -> None:
    data = (
        csv_bytes([good_row()])
        + b",,,,,,,,,,,,,,,\n\n"
        + csv_bytes([good_row(sku="B")]).split(b"\n", 1)[1]
    )
    assert [row.number for row in read(data).rows] == [2, 5]


def test_a_quoted_newline_is_one_row() -> None:
    sheet = read(csv_bytes([good_row(description="line one\nline two"), good_row(sku="B")]))
    assert [row.number for row in sheet.rows] == [2, 3]
    assert sheet.rows[0].cells["description"].value == "line one\nline two"


def test_missing_required_columns_are_named() -> None:
    columns = [name for name in COLUMNS if name not in {"price", "gender"}]
    error = refused(csv_bytes([good_row()], columns=columns), "missing_columns")
    assert "gender" in error.message and "price" in error.message


def test_a_column_given_twice_is_refused() -> None:
    data = csv_bytes([good_row()], columns=[*COLUMNS, "Title"])
    refused(data, "duplicate_columns")


@pytest.mark.parametrize("data", [b"", b"\n\n", b"   \n"])
def test_an_empty_file_is_refused(data: bytes) -> None:
    error = refused(data, "invalid_file") if data == b"" else None
    if error is None:
        with pytest.raises(ApiError):
            read(data)


def test_a_file_that_is_not_utf8_is_refused_with_advice() -> None:
    error = refused(
        csv_bytes([good_row(title="Café")]).replace(b"\xc3\xa9", b"\xe9"), "invalid_file"
    )
    assert "UTF-8" in error.message


@pytest.mark.parametrize("junk", [b"\x00\x01\x02binary", b"a,b\x00c\n1,2\n", bytes(range(256))])
def test_binary_junk_is_not_a_csv(junk: bytes) -> None:
    with pytest.raises(ApiError) as caught:
        read(junk)
    assert caught.value.status_code == 422


def test_a_csv_with_an_unterminated_quote_is_refused() -> None:
    refused(csv_bytes([good_row()]) + b'sku,"never closed\n', "invalid_file")


def test_too_many_rows_are_refused_but_blank_rows_do_not_count() -> None:
    rows = [good_row(sku=f"S{i}", variant_sku=f"V{i}") for i in range(6)]
    error = refused(csv_bytes(rows), "too_many_rows", max_rows=5)
    assert "5 rows" in error.message
    assert len(read(csv_bytes(rows[:5]) + b"\n" * 50, max_rows=5).rows) == 5


def test_a_file_of_blank_rows_stops_early_instead_of_scanning_forever() -> None:
    refused(csv_bytes([good_row()]) + b"\n" * 2000, "too_many_rows", max_rows=2)


def test_a_wide_data_row_is_refused_even_with_a_valid_header() -> None:
    data = csv_bytes([]) + (b"," * (import_sheet.MAX_COLUMNS + 1000)) + b"\n"
    refused(data, "invalid_file")


def test_a_file_with_too_many_columns_is_refused() -> None:
    columns = [*COLUMNS, *[f"extra{i}" for i in range(import_sheet.MAX_COLUMNS)]]
    refused(csv_bytes([good_row()], columns=columns), "invalid_file")


def test_a_long_cell_is_cut_off_before_it_reaches_the_validators() -> None:
    sheet = read(csv_bytes([good_row(description="x" * 6_000)]))
    value = sheet.rows[0].cells["description"].value
    assert isinstance(value, str) and len(value) == import_sheet.MAX_CELL_CHARS + 1


def test_a_huge_cell_refuses_the_file() -> None:
    error = refused(csv_bytes([good_row(description="x" * 200_000)]), "invalid_file")
    assert "longer than" in error.message


# --- XLSX --------------------------------------------------------------------------------


def test_an_xlsx_is_read_like_a_csv_and_only_the_first_sheet_counts() -> None:
    sheet = read(xlsx_bytes([good_row(), good_row(sku="B", variant_sku="V2")], extra_sheet=True))
    assert sheet.format == "xlsx"
    assert [row.number for row in sheet.rows] == [2, 3]
    assert sheet.rows[0].cells["sku"].value == "KURTA-001"
    assert sheet.rows[0].cells["subcategory"].value is None  # an empty cell
    assert not sheet.rows[0].cells["title"].formula


def test_numbers_and_dates_keep_their_type_in_an_xlsx() -> None:
    book = openpyxl.Workbook()
    sheet = book.active
    assert sheet is not None
    sheet.append(list(COLUMNS))
    row = {
        **good_row(),
        "price": 1499,
        "weight_grams": 350,
        "mrp": 1999.5,
        "size": date(2026, 1, 2),
    }
    sheet.append([row[name] for name in COLUMNS])
    out = io.BytesIO()
    book.save(out)
    cells = read(out.getvalue()).rows[0].cells
    assert cells["price"].value == 1499 and cells["mrp"].value == 1999.5
    assert isinstance(cells["size"].value, datetime)


def test_a_formula_cell_is_flagged() -> None:
    data = xlsx_bytes([good_row()], formulas={(2, "title"): "=1+1"})
    cells = read(data).rows[0].cells
    assert cells["title"].formula is True
    assert cells["sku"].formula is False


def test_an_xlsx_with_a_bad_zip_is_refused() -> None:
    refused(b"PK\x03\x04 this is not really a zip", "invalid_file")
    refused(xlsx_bytes([good_row()])[:300], "invalid_file")


def test_a_zip_that_is_not_a_workbook_is_refused() -> None:
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w") as archive:
        archive.writestr("hello.txt", "hi")
    refused(out.getvalue(), "invalid_file")


@pytest.mark.parametrize(
    "part",
    ["xl/vbaProject.bin", "xl/externalLinks/externalLink1.xml", "xl/embeddings/oleObject1.bin"],
)
def test_macros_links_and_embedded_objects_are_refused(part: str) -> None:
    error = refused(with_parts(xlsx_bytes([good_row()]), {part: b"x"}), "invalid_file")
    assert "macros" in error.message


def test_a_zip_bomb_is_refused_by_ratio() -> None:
    bomb = with_parts(xlsx_bytes([good_row()]), {"xl/media/bomb.bin": bytes(3 * 1024 * 1024)})
    refused(bomb, "invalid_file")


def test_a_workbook_that_unpacks_to_too_much_is_refused() -> None:
    parts = {f"xl/media/p{i}.bin": bytes(1024 * 1024) for i in range(51)}
    refused(with_parts(xlsx_bytes([good_row()]), parts), "invalid_file")


def quickly_refused(data: bytes, max_rows: int = 1000) -> ApiError:
    """Refused as `invalid_file` well within a second (max_rows: the import's default)."""
    started = time.perf_counter()
    error = refused(data, "invalid_file", max_rows)
    assert time.perf_counter() - started < 1.0
    return error


def test_a_small_workbook_of_millions_of_tiny_strings_is_refused_at_once() -> None:
    # The file from the report: under 700 KB, 51 MB unpacked at a ratio of 75, so the total and
    # the ratio pass. openpyxl spent minutes reading its shared strings before any row.
    book = bloated_strings(3_000_000)
    assert len(book) < 1024 * 1024
    quickly_refused(book)


@pytest.mark.parametrize(
    "name", ["xl/sharedStrings.xml", "xl/media/strings.bin"], ids=["usual-name", "any-name"]
)
def test_a_string_table_within_every_size_limit_is_refused_by_its_count(name: str) -> None:
    # Within the size of one part too: what costs openpyxl is the number of strings. openpyxl
    # finds the table by its content type, so the part's name decides nothing.
    error = quickly_refused(bloated_strings(400_000, name))
    assert "different texts" in error.message and "product sheet" in error.message


def test_a_row_of_half_a_million_cells_is_refused_at_once() -> None:
    # openpyxl parses every cell of a row, however few columns are read: about 15 s for this one,
    # which is within the upload limit (10 MB unpacked, at a ratio of 5).
    book = with_parts(
        xlsx_bytes([good_row()]), {"xl/worksheets/sheet1.xml": wide_row_sheet(500_000)}
    )
    assert len(book) < 2 * 1024 * 1024
    error = quickly_refused(book)
    assert "A row" in error.message


def test_a_product_sheet_with_heavy_formatting_is_still_read() -> None:
    # What real workbooks carry: thousands of cell formats gathered over the years, and a range
    # formatted well below the products (A1:Z5000), whose empty cells Excel keeps.
    book = with_parts(
        xlsx_bytes([good_row()]),
        {
            "xl/styles.xml": bloated_stylesheet(20_000, 500),
            "xl/worksheets/sheet1.xml": formatted_sheet([good_row()], 5000, 26),
        },
    )
    sheet = read(book, max_rows=1000)
    assert [row.number for row in sheet.rows] == [2]
    assert sheet.rows[0].cells["sku"].value == "KURTA-001"


# The two below count up to a whole budget before they refuse, about half a second (more with
# coverage measuring every line), so they are not timed like the bombs above.


def test_formatting_beyond_what_excel_allows_is_refused_and_says_so() -> None:
    styles = bloated_stylesheet(400_000, 10, lean=True)
    assert len(styles) < import_sheet.MAX_PART_BYTES
    book = with_parts(xlsx_bytes([good_row()]), {"xl/styles.xml": styles})
    error = refused(book, "invalid_file", max_rows=1000)
    assert "formatting" in error.message


def test_more_formatted_cells_than_the_rows_read_can_hold_are_refused_and_says_so() -> None:
    # Every row the reader may scan, formatted across more than the columns it reads.
    sheet = formatted_sheet([good_row()], 6000, 50)
    book = with_parts(xlsx_bytes([good_row()]), {"xl/worksheets/sheet1.xml": sheet})
    error = refused(book, "invalid_file", max_rows=1000)
    assert "cells" in error.message and "empty" in error.message


def test_a_part_that_unpacks_to_more_than_it_says_is_refused() -> None:
    # The size checks read the sizes the zip states. zipfile never unpacks past them (the CRC
    # check fails), so a file that understates them is refused, not read in full.
    sheet = "xl/worksheets/sheet1.xml"
    book = with_parts(xlsx_bytes([good_row()]), {sheet: wide_row_sheet(500_000)})
    error = quickly_refused(with_stated_size(book, sheet, 4096))
    assert error.message == "This is not a valid .xlsx file"


def test_one_part_that_unpacks_to_too_much_is_refused() -> None:
    # Random bytes do not compress, so the ratio passes, and the total is under its limit.
    big = random.Random(1).randbytes(import_sheet.MAX_PART_BYTES + 1)  # noqa: S311
    refused(with_parts(xlsx_bytes([good_row()]), {"xl/media/photo.bin": big}), "invalid_file")


def test_a_full_sheet_with_a_shared_string_table_is_still_read() -> None:
    # The most a sheet within the limits holds, written as Excel writes it: every cell of
    # max_rows rows by MAX_COLUMNS columns a different string from the shared table.
    columns = [*COLUMNS, *[f"extra{i}" for i in range(import_sheet.MAX_COLUMNS - len(COLUMNS))]]
    rows = [[f"{column}-{number}" for column in columns] for number in range(100)]
    sheet = read(shared_string_book([columns, *rows]), max_rows=100)
    assert len(sheet.rows) == 100
    assert sheet.rows[-1].cells["sku"].value == "sku-99"


def test_openpyxl_parses_with_expat_like_the_size_checks() -> None:
    # The checks count elements with expat. lxml (libxml2) would read encodings expat refuses.
    assert openpyxl.xml.LXML is False


def test_a_workbook_with_too_many_parts_is_refused() -> None:
    parts = {f"xl/media/p{i}.txt": b"x" for i in range(import_sheet.MAX_ZIP_ENTRIES + 1)}
    refused(with_parts(xlsx_bytes([good_row()]), parts), "invalid_file")


def test_defusedxml_is_active_in_openpyxl() -> None:
    assert openpyxl.DEFUSEDXML is True


def test_an_entity_declaration_in_the_workbook_xml_is_refused() -> None:
    book = xlsx_bytes([good_row()])
    sheet_xml = zipfile.ZipFile(io.BytesIO(book)).read("xl/worksheets/sheet1.xml").decode()
    attack = (
        '<?xml version="1.0"?><!DOCTYPE x [<!ENTITY a "aaaaaaaaaa"><!ENTITY b "&a;&a;&a;&a;">]>'
        + sheet_xml.split("?>", 1)[-1]
    )
    refused(with_parts(book, {"xl/worksheets/sheet1.xml": attack.encode()}), "invalid_file")


def test_too_many_rows_in_an_xlsx() -> None:
    rows = [good_row(sku=f"S{i}", variant_sku=f"V{i}") for i in range(6)]
    refused(xlsx_bytes(rows), "too_many_rows", max_rows=5)


# --- Reading cells -----------------------------------------------------------------------


def text(value: object, **kw: Any) -> str | None:
    return read_text(Cell(value, **kw))


def error_of(call: Any) -> CellError:
    with pytest.raises(CellError) as caught:
        call()
    return caught.value


def test_text_is_trimmed_and_empty_is_none() -> None:
    assert text("  hello  ") == "hello"
    assert text("  hello  ") == "hello"
    assert text("   ") is None and text(None) is None and text("") is None


def test_numbers_in_text_columns_become_text() -> None:
    assert text(38) == "38" and text(38.0) == "38" and text(12.5) == "12.5"
    assert text(Decimal("7")) == "7"
    assert text(True) == "yes"


@pytest.mark.parametrize(
    "value", ["=1+1", "=cmd|' /C calc'!A0", "+1+1", "-2+3", "@SUM(A1)", "\t=1", "\r=1", "-"]
)
def test_text_a_spreadsheet_would_run_as_a_formula_is_refused(value: str) -> None:
    assert error_of(lambda: text(value)).code in {"formula_like", "formula"}


def test_a_real_formula_cell_is_refused_whatever_it_says() -> None:
    assert error_of(lambda: text("hello", formula=True)).code == "formula"
    assert error_of(lambda: text(None, formula=True)).code == "formula"


def test_a_formula_start_in_the_middle_is_fine() -> None:
    assert text("price = 5 - 3") == "price = 5 - 3"
    assert text("a+b") == "a+b"


@pytest.mark.parametrize("value", ["a\x00b", "a\x07b", "a\x1bb", "a\x7fb"])
def test_control_characters_are_refused(value: str) -> None:
    assert error_of(lambda: text(value)).code == "invalid_characters"


def test_newlines_and_tabs_inside_text_are_allowed() -> None:
    assert text("one\ntwo\tthree") == "one\ntwo\tthree"


@pytest.mark.parametrize("value", [datetime(2026, 1, 2, tzinfo=UTC), date(2026, 1, 2), object()])
def test_dates_and_other_objects_are_not_text(value: object) -> None:
    assert error_of(lambda: text(value)).code == "invalid_text"


def test_overlong_text_is_refused() -> None:
    assert error_of(lambda: text("x" * 5001)).code == "too_long"


# --- What openpyxl would do with the rest of a workbook ----------------------------------
# Each of these took openpyxl minutes (or for ever) in a file of a few KB, within every count.
# The import needs the rows of the first sheet only, so the rest is not worked on at all. The
# tests look at what is asked of openpyxl instead of timing it.


def _part(data: bytes, name: str) -> bytes:
    return zipfile.ZipFile(io.BytesIO(data)).read(name)


def _edited(data: bytes, name: str, old: bytes, new: bytes) -> bytes:
    content = _part(data, name)
    assert old in content
    return with_parts(data, {name: content.replace(old, new, 1)})


def test_a_sheet_declared_again_and_again_is_opened_once(monkeypatch: pytest.MonkeyPatch) -> None:
    # openpyxl's loader sizes every declared sheet, reading all of one that states no <dimension>.
    data = xlsx_bytes([good_row()])
    declared = re.search(rb"<sheet [^>]*/>", _part(data, "xl/workbook.xml"))
    assert declared
    data = _edited(data, "xl/workbook.xml", declared[0], declared[0] * 500)
    opened: list[str] = []
    open_part = zipfile.ZipFile.open

    def spy(archive: zipfile.ZipFile, name: Any, *args: Any, **options: Any) -> Any:
        opened.append(getattr(name, "filename", name))
        return open_part(archive, name, *args, **options)

    monkeypatch.setattr(zipfile.ZipFile, "open", spy)
    assert [row.number for row in read(data).rows] == [2]
    assert opened.count("xl/worksheets/sheet1.xml") == 2  # counted, then read


def test_a_strict_open_xml_workbook_is_refused_with_what_to_do() -> None:
    # openpyxl cannot read one. The answer used to be that the workbook has no sheets.
    data = xlsx_bytes([good_row()])
    transitional, strict = "http://schemas.openxmlformats.org/", "http://purl.oclc.org/ooxml/"
    parts = {
        name: _part(data, name)
        .replace(f"{transitional}spreadsheetml/2006/".encode(), f"{strict}spreadsheetml/".encode())
        .replace(
            f"{transitional}officeDocument/2006/".encode(), f"{strict}officeDocument/".encode()
        )
        for name in ("xl/workbook.xml", "xl/_rels/workbook.xml.rels", SHEET)
    }
    message = refused(with_parts(data, parts), "invalid_file").message
    assert "Strict Open XML" in message and "Excel Workbook (.xlsx)" in message


def test_the_first_worksheet_is_read_past_a_chart_sheet() -> None:
    book = openpyxl.load_workbook(io.BytesIO(xlsx_bytes([good_row()])))
    chart = BarChart()
    chart.add_data(Reference(book.worksheets[0], min_col=1, min_row=1, max_row=2))
    book.create_chartsheet("Chart", 0).add_chart(chart)
    out = io.BytesIO()
    book.save(out)
    assert read(out.getvalue()).rows[0].cells["sku"].value == "KURTA-001"


@pytest.mark.parametrize(
    "relationship",
    [
        f'Type="worksheet" Target="{"a/" * 90_000}"',
        f'Type="{"a" * 180_000}chartsheet" Target="worksheets/sheet1.xml"',
    ],
    ids=["target", "type"],
)
def test_many_sheets_with_one_long_relationship_are_refused_at_once(relationship: str) -> None:
    # It was worked through again for every sheet: 4 KB took 15 seconds.
    data = _edited(
        xlsx_bytes([good_row()]),
        "xl/_rels/workbook.xml.rels",
        b"<Relationship ",
        f'<Relationship Id="a" {relationship}/><Relationship '.encode(),
    )
    # Past the 250 sheets the reader tries, and few enough that parsing them is not what is timed.
    sheets = f'<sheets xmlns:r="{REL_NS}">{"<sheet r:id='a'/>" * 1_000}'
    data = _edited(data, "xl/workbook.xml", b"<sheets>", sheets.encode())
    assert "no sheets" in quickly_refused(data).message


def test_a_relationship_named_by_many_sheets_is_worked_through_once(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # The same guard as above, without a stopwatch: a slow machine cannot fail it.
    data = _edited(
        xlsx_bytes([good_row()]),
        "xl/_rels/workbook.xml.rels",
        b"<Relationship ",
        b'<Relationship Id="a" Type="worksheet" Target="nowhere.xml"/><Relationship ',
    )
    sheets = f'<sheets xmlns:r="{REL_NS}">{"<sheet r:id='a'/>" * 50}'
    data = _edited(data, "xl/workbook.xml", b"<sheets>", sheets.encode())
    resolved: list[str] = []
    normpath = posixpath.normpath

    def counted(path: str) -> str:
        resolved.append(path)
        return normpath(path)

    monkeypatch.setattr(posixpath, "normpath", counted)
    read(data)
    assert resolved.count("xl/nowhere.xml") == 1


@pytest.mark.parametrize("name", [SHEET, "xl/workbook.xml", "xl/styles.xml"])
def test_a_part_that_is_two_things_at_once_is_refused(name: str) -> None:
    # Each limit counted it once, and it was parsed for each thing it was.
    data = xlsx_bytes([good_row()])
    data = with_shared_strings(data, _part(data, name), name)
    assert "not a normal" in refused(data, "invalid_file").message


def test_what_is_read_besides_the_cells_is_limited_together() -> None:
    # Plain text costs time as well, and no other limit counts it.
    book = xlsx_bytes([good_row()])
    size = import_sheet.MAX_OTHER_BYTES // 2
    # It packs, but not like a bomb.
    text = random.Random(1).randbytes(size // 200).hex() * 100  # noqa: S311
    parts = {
        name: _part(book, name).replace(end, text.encode() + end)
        for name, end in (("xl/workbook.xml", b"</workbook>"), ("xl/styles.xml", b"</styleSheet>"))
    }
    assert read(with_parts(book, {"xl/styles.xml": parts["xl/styles.xml"]})).rows
    assert "formatting" in quickly_refused(with_parts(book, parts)).message


def test_defined_names_are_never_interpreted() -> None:
    # openpyxl matches a print range with a regex that takes quadratic time on a long value, while
    # it holds the interpreter lock: 22 KB held the whole app for a minute.
    names = f'<definedName name="_xlnm.Print_Titles" localSheetId="0">{"a" * 200}</definedName>'
    data = _edited(
        xlsx_bytes([good_row()]),
        "xl/workbook.xml",
        b"<definedNames />",
        f"<definedNames>{names}</definedNames>".encode(),
    )
    assert [row.number for row in read(data).rows] == [2]


def test_a_formula_is_flagged_and_never_translated() -> None:
    # A shared formula was translated once per cell that used it (tokens x cells), and its
    # tokenizer is quadratic in brackets: a 12 KB file took 50 s.
    header = "".join(f'<c t="inlineStr"><is><t>{name}</t></is></c>' for name in COLUMNS)
    unreadable = "[" * 50  # the tokenizer raises on this, so reading proves it was not run
    cells = (
        f'<c r="A2"><f t="shared" si="0">{unreadable}</f></c>'
        '<c r="B2"><f t="shared" si="1">A1+B1</f></c><c r="C2"><f t="shared" si="1"/></c>'
    )
    sheet = (
        f'<worksheet xmlns="{MAIN_NS}"><sheetData><row r="1">{header}</row>'
        f'<row r="2">{cells}</row></sheetData></worksheet>'
    )
    data = with_parts(xlsx_bytes([]), {"xl/worksheets/sheet1.xml": sheet.encode()})
    (row,) = read(data).rows
    assert [row.cells[name].formula for name in COLUMNS[:3]] == [True, True, True]


def test_a_namespace_cannot_switch_the_counting_off() -> None:
    # expat refuses a namespace that holds the parser's separator. With a space as ours, a space
    # in one stopped the count at the root element, while openpyxl (which uses "}") read on.
    data = bloated_strings(100_000)
    table = _part(data, "xl/sharedStrings.xml").replace(b"<sst ", b'<sst xmlns:z="a b" ', 1)
    error = refused(with_parts(data, {"xl/sharedStrings.xml": table}), "invalid_file")
    assert "different texts" in error.message


def test_a_very_long_namespace_is_refused() -> None:
    # Its name is built again for every element: 1 MB over 150,000 elements took minutes.
    extra = f'<x xmlns="{"n" * 5_000}"><a/></x>'.encode()
    refused(with_shared_strings(xlsx_bytes([good_row()]), extra), "invalid_file")


@pytest.mark.parametrize("name", ["<p:a{}/>", '<x p:a{}=""/>'], ids=["element", "attribute"])
def test_very_many_different_names_are_refused(name: str) -> None:
    # The parsers keep every name with its namespace: 370,000 in 760 KB took a gigabyte of memory.
    namespace = "http://x/\U0001f600" + "u" * 245

    def book(count: int) -> bytes:
        names = "".join(name.format(i) for i in range(count))
        table = f'<sst xmlns="{MAIN_NS}" xmlns:p="{namespace}"><si>{names}</si></sst>'
        return with_shared_strings(xlsx_bytes([good_row()]), table.encode())

    assert read(book(import_sheet.MAX_NAMES // 2)).rows
    quickly_refused(book(import_sheet.MAX_NAMES + 1))


def styles_part(formats: int, styles: int, code: str = "0.000") -> bytes:
    """A stylesheet with `formats` number formats and `styles` named styles that use one."""
    number_formats = "".join(
        f'<numFmt numFmtId="{200 + i}" formatCode="{code}{i}"/>' for i in range(formats)
    )
    refs = '<xf numFmtId="200" fontId="0" fillId="0" borderId="0"/>' * styles
    names = "".join(f'<cellStyle name="style {i}" xfId="{i}"/>' for i in range(styles))
    return (
        f'<styleSheet xmlns="{MAIN_NS}"><numFmts>{number_formats}</numFmts><fonts><font/></fonts>'
        "<fills><fill><patternFill/></fill></fills><borders><border/></borders>"
        f"<cellStyleXfs>{refs}</cellStyleXfs><cellXfs><xf/></cellXfs>"
        f"<cellStyles>{names}</cellStyles></styleSheet>"
    ).encode()


def test_a_workbook_with_many_formats_and_named_styles_is_read() -> None:
    data = with_parts(xlsx_bytes([good_row()]), {"xl/styles.xml": styles_part(250, 500)})
    assert [row.number for row in read(data).rows] == [2]


@pytest.mark.parametrize(
    "styles",
    [
        styles_part(import_sheet.MAX_FORMATS + 1, 1),
        # openpyxl reads a format's text in time quadratic in its brackets.
        styles_part(1, 1, code="[" * 2_000),
        styles_part(1, 1).replace(
            b'formatCode="0.0000"/>', b"><formatCode>" + b"[" * 2_000 + b"</formatCode></numFmt>"
        ),
    ],
    ids=["many-formats", "long-format", "format-as-a-child"],
)
def test_number_formats_that_take_for_ever_are_refused(styles: bytes) -> None:
    refused(with_parts(xlsx_bytes([good_row()]), {"xl/styles.xml": styles}), "invalid_file")


@pytest.mark.parametrize("method", [zipfile.ZIP_BZIP2, zipfile.ZIP_LZMA])
def test_a_part_packed_as_no_spreadsheet_program_does_is_refused_unopened(
    method: int, monkeypatch: pytest.MonkeyPatch
) -> None:
    data = xlsx_bytes([good_row()])
    out = io.BytesIO(data)
    with zipfile.ZipFile(out, "a") as archive:
        archive.writestr("xl/media/extra.bin", b"x" * 100, compress_type=method)

    def opened(*_: object, **__: object) -> None:
        raise AssertionError("a part was opened")

    monkeypatch.setattr(zipfile.ZipFile, "open", opened)
    error = refused(out.getvalue(), "invalid_file")
    assert error.message == "This .xlsx file is not a normal spreadsheet"


# --- Attributes, and what the reader never builds -----------------------------------------

LONG = "A" * (import_sheet.MAX_ATTRIBUTE_CHARS + 1)


@pytest.mark.parametrize(
    ("part", "before", "element"),
    [
        (SHEET, b"<sheetData>", f'<sheetProtection password="{LONG}"/>'),
        ("xl/workbook.xml", b"<bookViews>", f'<workbookProtection workbookPassword="{LONG}"/>'),
        ("xl/workbook.xml", b"<bookViews>", f'<workbookProtection revisionsPassword="{LONG}"/>'),
        ("xl/styles.xml", b"<fonts", f'<x a="{LONG}"/>'),
        ("[Content_Types].xml", b"<Override", f'<Default Extension="{LONG}"/>'),
        ("xl/_rels/workbook.xml.rels", b"<Relationship ", f'<Relationship Id="{LONG}"/>'),
    ],
)
def test_a_very_long_attribute_is_refused_in_any_part_that_is_read(
    part: str, before: bytes, element: str
) -> None:
    # openpyxl hashes a protection password in time quadratic in its length: 6 KB (packed) kept a
    # worker busy for minutes.
    book = xlsx_bytes([good_row()])
    quickly_refused(_edited(book, part, before, element.encode() + before))


@pytest.mark.parametrize("encoding", ["utf-8", "utf-16", "windows-1252"])
@pytest.mark.parametrize("name", ["xl/media/image1.svg", "anything.bin"])
def test_a_very_long_attribute_is_refused_whatever_the_name_and_encoding(
    name: str, encoding: str
) -> None:
    xml = f'<?xml version="1.0" encoding="{encoding}"?><p:x xmlns:p="u" p:a="{LONG}"/>'
    quickly_refused(with_shared_strings(xlsx_bytes([good_row()]), xml.encode(encoding), name))


def test_a_part_that_is_not_read_may_hold_anything() -> None:
    # A picture drawn in SVG has its bitmap in one attribute, of any length.
    picture = f'<svg xmlns:x="u"><image x:href="data:image/png;base64,{LONG}"/></svg>'
    book = with_parts(xlsx_bytes([good_row()]), {"xl/media/image1.svg": picture.encode()})
    assert [row.number for row in read(book).rows] == [2]


def test_a_protected_workbook_is_read_and_its_passwords_are_never_hashed(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    book = openpyxl.load_workbook(io.BytesIO(xlsx_bytes([good_row()])))
    sheet = book.worksheets[0]
    sheet.protection.set_password("secret")
    sheet.protection.enable()
    book.security.workbookPassword = "secret"  # noqa: S105 (test data)
    # What Excel writes since 2013, and the ranges of a conditional format it had to split up.
    sheet.protection.algorithmName = "SHA-512"
    sheet.protection.hashValue = "A" * 86 + "=="
    sheet.protection.saltValue = "A" * 22 + "=="
    out = io.BytesIO()
    book.save(out)
    ranges = " ".join(f"XFD{n}:XFD{n}" for n in range(1_040_000, 1_048_192))
    protected = _edited(
        out.getvalue(), SHEET, b"</sheetData>", f'</sheetData><x sqref="{ranges}"/>'.encode()
    )
    assert b'password="' in _part(protected, SHEET)

    def hashed(*_: object) -> str:
        raise AssertionError("a password was hashed")

    monkeypatch.setattr("openpyxl.worksheet.protection.hash_password", hashed)
    monkeypatch.setattr("openpyxl.workbook.protection.hash_password", hashed)
    assert [row.number for row in read(protected).rows] == [2]


def test_attributes_beyond_those_of_a_full_workbook_are_refused(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(import_sheet, "MAX_ALL_ATTRIBUTES_CHARS", 20_000)
    book = xlsx_bytes([good_row()])
    assert read(book).rows
    refused(with_shared_strings(book, f'<x a="{"n" * 20_000}"/>'.encode()), "invalid_file")
    # An empty attribute costs time too.
    empty = "<x>" + '<x a="" b=""/>' * 1_200 + "</x>"
    refused(with_shared_strings(book, empty.encode()), "invalid_file")


@pytest.mark.parametrize(
    "xml",
    [
        "<x " + " ".join(f'a{i}=""' for i in range(150_000)) + "/>",
        f"<x><!--{'-a' * 450_000}--></x>",
    ],
    ids=["tag", "comment"],
)
def test_a_tag_or_comment_of_a_megabyte_is_refused(xml: str) -> None:
    # One tag has to be in memory whole before its attributes can be counted.
    quickly_refused(with_shared_strings(xlsx_bytes([good_row()]), xml.encode()))


def test_a_long_attribute_is_read_wherever_it_is_in_a_part() -> None:
    # expat puts off reading a tag it has in part, and then does not say where the tag starts.
    book = xlsx_bytes([good_row(description="long " * 900) for _ in range(300)])
    assert len(_part(book, SHEET)) > 2 * import_sheet.MAX_TAG_BYTES
    ranges = " ".join(f"XFD{n}:XFD{n}" for n in range(1_040_000, 1_048_192))
    end = f'</sheetData><x sqref="{ranges}"/>'.encode()
    assert len(read(_edited(book, SHEET, b"</sheetData>", end), max_rows=300).rows) == 300


def test_long_text_is_not_taken_for_a_long_tag() -> None:
    xml = f"<x>{'text ' * 200_000}</x>"
    assert read(with_shared_strings(xlsx_bytes([good_row()]), xml.encode())).rows


def test_rows_without_cells_count_like_cells() -> None:
    # 850,000 of them in 230 KB took 6 seconds.
    rows = b'<row r="1"/>' * 80_000
    book = _edited(xlsx_bytes([good_row()]), SHEET, b"</sheetData>", rows + b"</sheetData>")
    assert "empty" in refused(book, "invalid_file").message


def test_strings_of_very_many_pieces_are_refused() -> None:
    # openpyxl builds a font for each: 420,000 in 160 KB took 5 seconds.
    strings = f"<si>{'<r/>' * 1_000}</si>" * 204
    table = f'<sst xmlns="{MAIN_NS}">{strings}</sst>'.encode()
    refused(with_shared_strings(xlsx_bytes([good_row()]), table), "invalid_file")


@pytest.mark.parametrize("part", ["strings", "sheet", "styles"])
@pytest.mark.parametrize("filler", ["x<?a?>", "x<!---->", "x<![CDATA[y]]>"])
def test_text_in_very_many_pieces_is_refused_at_once(
    part: str, filler: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    # The text around each comment or instruction is joined again: 2.6 million of them in 225 KB
    # took minutes. (Random padding got such a file past the ratio check.)
    monkeypatch.setattr(import_sheet, "MAX_COMPRESSION_RATIO", 10_000)
    xml = f"<x>{filler * 500_000}</x>"
    book = xlsx_bytes([good_row()])
    if part == "strings":
        book = with_shared_strings(book, xml.encode())
    elif part == "sheet":
        book = _edited(book, SHEET, b"<sheetData>", f"{xml}<sheetData>".encode())
    else:
        book = with_parts(book, {"xl/styles.xml": xml.encode()})
    quickly_refused(book)


@pytest.mark.parametrize("filler", ["<?a?>", "<!---->"])
def test_the_comments_allowed_in_long_text_cost_little(
    filler: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Each one joins all the text before it again, so a thousand in 16 MB took ten seconds.
    monkeypatch.setattr(import_sheet, "MAX_COMPRESSION_RATIO", 10_000)

    def book(count: int) -> bytes:
        xml = ("\U0001f600" + "a" * 15_500 + filler) * count
        table = f'<sst xmlns="{MAIN_NS}">{xml}</sst>'
        return with_shared_strings(xlsx_bytes([good_row()]), table.encode())

    started = time.process_time()
    assert read(book(import_sheet.MAX_COMMENTS), 1000).rows
    assert time.process_time() - started < 1.0
    quickly_refused(book(import_sheet.MAX_COMMENTS + 1))


def test_very_many_namespace_prefixes_are_refused() -> None:
    def book(count: int) -> bytes:
        names = "".join(f'<b{i}:q xmlns:b{i}="x"/>' for i in range(count))
        table = f'<sst xmlns="{MAIN_NS}"><si>{names}</si></sst>'
        return with_shared_strings(xlsx_bytes([good_row()]), table.encode())

    assert read(book(import_sheet.MAX_NAMES // 2)).rows
    quickly_refused(book(import_sheet.MAX_NAMES + 1))


def test_a_few_comments_and_cdata_in_every_string_are_read() -> None:
    row = {name: str(value) for name, value in good_row().items()}
    rows = [[f"{row.get(name, '')} {number}" for name in COLUMNS] for number in range(100)]
    book = shared_string_book([list(COLUMNS), *rows])
    name = "xl/sharedStrings.xml"
    table = _part(book, name).replace(b"<t>", b"<t><![CDATA[").replace(b"</t>", b"]]></t>")
    sheet = read(with_parts(book, {name: b"<?a b?><!-- c -->" + table}))
    assert sheet.rows[-1].cells["sku"].value == "KURTA-001 99"


def test_only_the_dates_are_taken_from_the_styles() -> None:
    # openpyxl's loader compares the fonts whose hashes collide, which a file can choose: 20,000
    # of them in 250 KB took minutes. An unreadable font shows that no font is looked at.
    styles = (
        f'<styleSheet xmlns="{MAIN_NS}"><numFmts><numFmt numFmtId="200" formatCode="dd/mm/yy"/>'
        '<numFmt numFmtId="201" formatCode="[h]:mm"/><numFmt numFmtId="202" formatCode="0.0"/>'
        '</numFmts><fonts><font><charset val="unreadable"/></font></fonts><cellStyleXfs>'
        '<xf numFmtId="14"/></cellStyleXfs><cellXfs><xf/><xf numFmtId="14"/><xf numFmtId="200"/>'
        '<xf numFmtId="201"/><xf numFmtId="202"/></cellXfs></styleSheet>'
    )
    names = "".join(f'<c t="inlineStr"><is><t>{name}</t></is></c>' for name in COLUMNS)
    cells = "".join(f'<c s="{style}"><v>2</v></c>' for style in range(5))
    sheet = (
        f'<worksheet xmlns="{MAIN_NS}"><sheetData><row>{names}</row><row>{cells}</row></sheetData>'
        "</worksheet>"
    )
    book = with_parts(xlsx_bytes([]), {"xl/styles.xml": styles.encode(), SHEET: sheet.encode()})
    (row,) = read(book).rows
    day = datetime(1900, 1, 2)
    values = [row.cells[name].value for name in COLUMNS[:5]]
    assert values == [2, day, day, timedelta(days=2), 2]
    # A workbook made on an old Mac counts from 1904.
    mac = _edited(book, "xl/workbook.xml", b"<workbookPr", b'<workbookPr date1904="1"')
    assert read(mac).rows[0].cells["title"].value == datetime(1904, 1, 3)


def test_rich_text_is_read_without_its_formatting() -> None:
    text = "<r><t>Block-</t></r><r><rPr><b/></rPr><t>print</t></r><rPh><t>no</t></rPh>"
    names = "".join(f'<c t="inlineStr"><is><t>{name}</t></is></c>' for name in COLUMNS)
    cells = f'<c t="inlineStr"><is>{text}</is></c><c t="s"><v>0</v></c><c t="s"><v>1</v></c>'
    sheet = (
        f'<worksheet xmlns="{MAIN_NS}"><sheetData><row>{names}</row><row>{cells}</row></sheetData>'
        "</worksheet>"
    )
    # A long blank text is read as empty: in every cell of a sheet it took 9 seconds to see.
    table = f'<sst xmlns="{MAIN_NS}"><si>{text}</si><si><t>{" " * 9_000}</t></si></sst>'
    book = with_shared_strings(with_parts(xlsx_bytes([]), {SHEET: sheet.encode()}), table.encode())
    (row,) = read(book).rows
    values = [row.cells[name].value for name in COLUMNS[:3]]
    assert values == ["Block-print", "Block-print", ""]


def test_a_date_out_of_range_leaves_no_warning_behind(recwarn: pytest.WarningsRecorder) -> None:
    # Python keeps each different warning text, which quotes the file, until the process ends.
    book = openpyxl.load_workbook(io.BytesIO(xlsx_bytes([good_row()])))
    cell = book.worksheets[0]["B2"]
    cell.value = 99999999999
    cell.number_format = "dd/mm/yyyy"
    out = io.BytesIO()
    book.save(out)
    recwarn.clear()
    assert read(out.getvalue()).rows[0].cells["title"].value == "#VALUE!"
    assert not recwarn.list


def test_long_text_in_every_cell_is_refused_as_a_whole() -> None:
    long = "x" * import_sheet.MAX_CELL_CHARS
    rows = [good_row(title=long, description=long) for _ in range(10)]
    # Within one text per row the import may have, the rows say what is wrong with each of them.
    assert len(read(xlsx_bytes(rows), max_rows=30).rows) == 10
    error = refused(xlsx_bytes(rows), "invalid_file", max_rows=10)
    assert "far more text" in error.message


def test_one_long_shared_text_is_kept_once_for_all_its_cells() -> None:
    # A copy for each cell, at four bytes a character, took 825 MB for a file of 7 KB.
    long = "\N{SHOPPING BAGS}" * (import_sheet.MAX_CELL_CHARS + 1_000)
    rows = read(shared_string_book([list(COLUMNS), [long] * len(COLUMNS)])).rows
    values = [cell.value for cell in rows[0].cells.values()]
    assert values[0] == long[: import_sheet.MAX_CELL_CHARS + 1]
    assert len({id(value) for value in values}) == 1
