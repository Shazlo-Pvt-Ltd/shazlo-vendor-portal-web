"""Builders for import test files: a CSV or an .xlsx made from rows of cells."""

import csv
import io
import random
import zipfile
from functools import cache
from typing import Any
from xml.sax.saxutils import escape

from openpyxl import Workbook
from openpyxl.utils import get_column_letter

# The columns of the generic sheet the reading tests use: any names would do (the reader knows
# nothing about products).
SHEET_COLUMNS = (
    "sku",
    "title",
    "description",
    "category",
    "subcategory",
    "gender",
    "fabric",
    "weight_grams",
    "returnable",
    "return_window_days",
    "variant_sku",
    "size",
    "color",
    "price",
    "mrp",
    "is_active",
)
# The import template's columns, written out so that a change to the template shows here.
IMPORT_COLUMNS = (
    "product_name",
    "gender",
    "product_type",
    "main_colour",
    "other_colours",
    "selling_price",
    "sizes_stock",
    "description",
    "material",
    "mrp",
)


def product_row(**changes: Any) -> dict[str, Any]:
    """One valid product of the import template; a test bends a field at a time."""
    row: dict[str, Any] = {
        "product_name": "Relaxed Linen Shirt",
        "gender": "Men",
        "product_type": "Shirts",
        "main_colour": "Beige",
        "other_colours": "White",
        "selling_price": "1899",
        "sizes_stock": "S:4, M:6, L:3, XL:0",
        "description": "Relaxed shirt in washed linen.",
        "material": "100% linen",
        "mrp": "2499",
    }
    return {**row, **changes}


def product_csv(rows: list[dict[str, Any]], **options: Any) -> bytes:
    options.setdefault("columns", IMPORT_COLUMNS)
    return csv_bytes(rows, **options)


def product_xlsx(rows: list[dict[str, Any]], **options: Any) -> bytes:
    options.setdefault("columns", IMPORT_COLUMNS)
    return xlsx_bytes(rows, **options)


def good_row(**changes: Any) -> dict[str, Any]:
    """One valid row (a product with one variant); a test bends a field at a time."""
    row: dict[str, Any] = {
        "sku": "KURTA-001",
        "title": "Block-print kurta",
        "description": "Hand block printed.",
        "category": "kurtas",
        "subcategory": "",
        "gender": "women",
        "fabric": "cotton",
        "weight_grams": "350",
        "returnable": "yes",
        "return_window_days": "7",
        "variant_sku": "KURTA-001-M",
        "size": "M",
        "color": "Indigo",
        "price": "1499",
        "mrp": "1999",
        "is_active": "yes",
    }
    return {**row, **changes}


def more_variant(sku: str = "KURTA-001", **changes: Any) -> dict[str, Any]:
    """A further row of the same product: details left blank, a new variant."""
    blank = dict.fromkeys(SHEET_COLUMNS, "")
    return {
        **blank,
        "sku": sku,
        "variant_sku": "KURTA-001-L",
        "size": "L",
        "color": "Indigo",
        "price": "1499",
        "mrp": "1999",
        **changes,
    }


def csv_bytes(
    rows: list[dict[str, Any]],
    columns: tuple[str, ...] | list[str] = SHEET_COLUMNS,
    delimiter: str = ",",
    bom: bool = False,
    header: list[str] | None = None,
) -> bytes:
    """`columns` picks the cells of each row; `header` (default: the same) is what the first row
    says, for a file whose column names are spelled differently."""
    out = io.StringIO(newline="")
    writer = csv.writer(out, delimiter=delimiter)
    writer.writerow(header or columns)
    for row in rows:
        writer.writerow([row.get(name, "") for name in columns])
    data = out.getvalue().encode("utf-8")
    return b"\xef\xbb\xbf" + data if bom else data


def xlsx_bytes(
    rows: list[dict[str, Any]],
    columns: tuple[str, ...] | list[str] = SHEET_COLUMNS,
    formulas: dict[tuple[int, str], str] | None = None,
    extra_sheet: bool = False,
) -> bytes:
    """An .xlsx whose first sheet holds the rows. `formulas` puts a real formula in a cell:
    `{(row number, column): "=1+1"}` (the header is row 1)."""
    workbook = Workbook()
    sheet = workbook.active
    assert sheet is not None  # noqa: S101
    sheet.append(list(columns))
    for row in rows:
        sheet.append([row.get(name) if row.get(name) != "" else None for name in columns])
    for (number, column), formula in (formulas or {}).items():
        sheet.cell(row=number, column=list(columns).index(column) + 1).value = formula
    if extra_sheet:
        workbook.create_sheet("Notes").append(["sku", "title"])
    out = io.BytesIO()
    workbook.save(out)
    return out.getvalue()


def with_parts(xlsx: bytes, parts: dict[str, bytes]) -> bytes:
    """The workbook with extra (or replaced) files inside its zip."""
    source = zipfile.ZipFile(io.BytesIO(xlsx))
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as target:
        for entry in source.infolist():
            if entry.filename not in parts:
                target.writestr(entry.filename, source.read(entry.filename))
        for name, content in parts.items():
            target.writestr(name, content)
    return out.getvalue()


def with_stated_size(xlsx: bytes, name: str, size: int) -> bytes:
    """The workbook with the central directory saying that `name` unpacks to `size` bytes, which
    is what the size checks read; the data itself is unchanged."""
    data = bytearray(xlsx)
    start = data.find(b"PK\x01\x02")
    while start != -1:
        name_length = int.from_bytes(data[start + 28 : start + 30], "little")
        if data[start + 46 : start + 46 + name_length] == name.encode():
            data[start + 24 : start + 28] = size.to_bytes(4, "little")
            return bytes(data)
        start = data.find(b"PK\x01\x02", start + 46)
    raise KeyError(name)


SHARED_STRINGS_TYPE = (
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"
)
SHARED_STRINGS_REL = (
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings"
)
MAIN_NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"


def with_shared_strings(xlsx: bytes, table: bytes, name: str = "xl/sharedStrings.xml") -> bytes:
    """The workbook with `table` as its shared-string table, registered where openpyxl looks for
    it (openpyxl itself writes every string inline, so its workbooks have none)."""
    source = zipfile.ZipFile(io.BytesIO(xlsx))
    types = source.read("[Content_Types].xml").replace(
        b"</Types>",
        f'<Override PartName="/{name}" ContentType="{SHARED_STRINGS_TYPE}"/></Types>'.encode(),
    )
    relationships = source.read("xl/_rels/workbook.xml.rels").replace(
        b"</Relationships>",
        f'<Relationship Id="rIdStrings" Type="{SHARED_STRINGS_REL}" '
        f'Target="/{name}"/></Relationships>'.encode(),
    )
    parts = {
        "[Content_Types].xml": types,
        "xl/_rels/workbook.xml.rels": relationships,
        name: table,
    }
    return with_parts(xlsx, parts)


def shared_string_book(rows: list[list[str]]) -> bytes:
    """An .xlsx written the way Excel writes one: every cell refers to a string in the shared
    table (`t="s"`), and the first row is the header."""
    strings: dict[str, int] = {}
    xml_rows = []
    for number, values in enumerate(rows, start=1):
        cells = "".join(
            f'<c r="{get_column_letter(column)}{number}" t="s">'
            f"<v>{strings.setdefault(value, len(strings))}</v></c>"
            for column, value in enumerate(values, start=1)
        )
        xml_rows.append(f'<row r="{number}">{cells}</row>')
    sheet = f'<worksheet xmlns="{MAIN_NS}"><sheetData>{"".join(xml_rows)}</sheetData></worksheet>'
    table = "".join(f"<si><t>{escape(value)}</t></si>" for value in strings)
    sst = (
        f'<sst xmlns="{MAIN_NS}" count="{len(strings)}" uniqueCount="{len(strings)}">{table}</sst>'
    )
    book = with_parts(xlsx_bytes([]), {"xl/worksheets/sheet1.xml": sheet.encode()})
    return with_shared_strings(book, sst.encode())


@cache
def bloated_strings(count: int, name: str = "xl/sharedStrings.xml") -> bytes:
    """A one-row workbook whose shared-string table holds `count` one-character strings. With 3
    million it is under 700 KB on the wire and unpacks to 51 MB at a ratio of about 75, within the
    old size and ratio checks; openpyxl reads the whole table before the first row, which took
    minutes. Cached: building and packing it takes a few seconds."""
    rng = random.Random(7)  # noqa: S311 (test data)
    letters = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"
    # A repeating block of random letters packs about as well as the file from the report.
    block = [f"<si><t>{rng.choice(letters)}</t></si>" for _ in range(1000)]
    body = "".join(block) * (count // len(block)) + "".join(block[: count % len(block)])
    table = f'<sst xmlns="{MAIN_NS}" count="{count}" uniqueCount="{count}">{body}</sst>'
    return with_shared_strings(xlsx_bytes([good_row()]), table.encode(), name)


def wide_row_sheet(cells: int) -> bytes:
    """A worksheet whose only row holds `cells` numbers: openpyxl parses every cell of a row,
    however few columns are asked for. Random numbers keep the part from packing well enough to
    trip the ratio check."""
    rng = random.Random(3)  # noqa: S311 (test data)
    row = "".join(f"<c><v>{rng.randrange(10**6)}</v></c>" for _ in range(cells))
    return (
        f'<worksheet xmlns="{MAIN_NS}"><sheetData><row r="1">{row}</row></sheetData></worksheet>'
    ).encode()


def formatted_sheet(rows: list[dict[str, Any]], through_row: int, columns: int) -> bytes:
    """A worksheet as Excel writes one whose owner formatted a range: the header and `rows` (as
    inline strings), then a styled empty cell in each of `columns` columns of every row down to
    `through_row`. Excel keeps such cells, so openpyxl parses them like any other."""
    lines = [list(SHEET_COLUMNS), *[[str(row.get(n, "")) for n in SHEET_COLUMNS] for row in rows]]
    xml_rows = []
    for number, values in enumerate(lines, start=1):
        cells = "".join(
            f'<c r="{get_column_letter(column)}{number}" t="inlineStr"><is><t>{escape(value)}</t>'
            "</is></c>"
            for column, value in enumerate(values, start=1)
            if value
        )
        xml_rows.append(f'<row r="{number}">{cells}</row>')
    for number in range(len(lines) + 1, through_row + 1):
        cells = "".join(
            f'<c r="{get_column_letter(column)}{number}" s="1"/>'
            for column in range(1, columns + 1)
        )
        xml_rows.append(f'<row r="{number}">{cells}</row>')
    sheet = f'<worksheet xmlns="{MAIN_NS}"><sheetData>{"".join(xml_rows)}</sheetData></worksheet>'
    return sheet.encode()


def bloated_stylesheet(formats: int, fonts: int, lean: bool = False) -> bytes:
    """A stylesheet with `formats` cell formats over `fonts` fonts, as a workbook gathers them
    from years of copying and pasting (Excel stops at 64,000 formats). `lean` writes each format
    in a few bytes, to stay under the size limit with far more of them (a random number in each
    keeps the part from packing well enough to trip the ratio check)."""
    font = '<font><sz val="{size}"/><color theme="1"/><name val="Calibri"/><family val="2"/></font>'
    xf = (
        '<xf numFmtId="0" fontId="{font}" fillId="0" borderId="0" xfId="0" applyFont="1" '
        'applyAlignment="1"><alignment horizontal="left" vertical="top" wrapText="1"/></xf>'
    )
    if lean:
        xf = '<xf numFmtId="{number}" fontId="0"/>'
    fonts_xml = "".join(font.format(size=9 + i % 20) for i in range(fonts))
    rng = random.Random(5)  # noqa: S311 (test data)
    formats_xml = "".join(
        xf.format(font=i % fonts, number=rng.randrange(10**5, 10**6)) for i in range(formats)
    )
    return (
        f'<styleSheet xmlns="{MAIN_NS}"><fonts count="{fonts}">{fonts_xml}</fonts>'
        '<fills count="2"><fill><patternFill patternType="none"/></fill>'
        '<fill><patternFill patternType="gray125"/></fill></fills>'
        '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>'
        '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/>'
        f'</cellStyleXfs><cellXfs count="{formats}">{formats_xml}</cellXfs>'
        '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>'
        "</styleSheet>"
    ).encode()
