"""Reads an uploaded `.xlsx` or `.csv` into rows, safely.

The file is hostile until proven otherwise. Everything here is bounded before any row is looked
at: the size (checked by the caller while the body streams in), the unpacked size and shape of an
`.xlsx` (a zip: a small file can unpack to gigabytes) and how many cells and strings its XML holds
(each costs openpyxl time), the number of columns, the length of a cell, and the number of data
rows. The XML of an `.xlsx` is parsed with `defusedxml`, so XML entity tricks are refused; macros
and external links are refused; formula cells are flagged so the importer can reject them (a value
is wanted, never a formula).

Only what an import needs is taken from an `.xlsx`: the cells of the first worksheet, the shared
strings and which cell formats are dates. `openpyxl` turns the cells into values, but its loader is
not used: it builds an object for everything else in the workbook (protection, styles, names,
validations, other sheets), and a file of a few KB could keep it busy for minutes in a dozen ways.

Nothing here knows about products: it returns the rows of the first sheet, keyed by column name.
"""

import csv
import io
import logging
import posixpath
import re
import zipfile
from collections.abc import Callable, Collection, Iterator, Sequence
from dataclasses import dataclass
from typing import IO, Any
from xml.etree.ElementTree import Element
from xml.parsers import expat

from openpyxl.packaging.relationship import get_rels_path
from openpyxl.styles.numbers import builtin_format_code, is_date_format, is_timedelta_format
from openpyxl.utils.datetime import CALENDAR_MAC_1904, CALENDAR_WINDOWS_1900
from openpyxl.worksheet import _reader
from openpyxl.worksheet._reader import INLINE_STRING, ROW_TAG, WorkSheetParser
from openpyxl.xml.constants import (
    ARC_CONTENT_TYPES,
    ARC_STYLE,
    ARC_WORKBOOK,
    REL_NS,
    SHARED_STRINGS,
    SHEET_MAIN_NS,
    XLSM,
    XLSX,
    XLTM,
    XLTX,
)
from openpyxl.xml.functions import fromstring, iterparse

from vendor_api.core.errors import ApiError

logger = logging.getLogger("vendor_api.import")

MAX_COLUMNS = 40
# Longer than any field a product can hold (4000), so a legitimate cell is never cut off here and a
# multi-megabyte cell never reaches the validators.
MAX_CELL_CHARS = 5000
# The text of all the columns read, on average per row of the most rows an import may have: a full
# row (a description of 4000, a name of 200 and the short columns) is below it. It bounds the work
# of the checks after this, which read every character.
MAX_ROW_CHARS = 5000
# The unpacked size of an `.xlsx`, over every file in the zip, and the most files it may hold.
MAX_UNPACKED_BYTES = 50 * 1024 * 1024
MAX_ZIP_ENTRIES = 200
# The most one file in the zip may unpack to. A sheet of the most rows an import may have (5000)
# by MAX_COLUMNS columns is about 8 MiB of XML when every cell holds a short value; twice that
# leaves room for long descriptions, and bounds what is held in memory for one part (every shared
# string is kept).
MAX_PART_BYTES = 16 * 1024 * 1024
# The most that what is read besides the sheet and the strings (content types, relationships,
# workbook, styles) may unpack to, together: plain text costs time too. The 64,000 cell formats
# Excel allows are about 10 MiB.
MAX_OTHER_BYTES = 12 * 1024 * 1024
# One entry that unpacks to this many times its packed size (and is not tiny) is a zip bomb.
MAX_COMPRESSION_RATIO = 100
# Each shared string and each cell costs microseconds, and every shared string of the workbook, and
# every cell of a row, is read before this module sees the first row: a 700 KB file of three
# million one-letter strings kept a worker busy for minutes. So the elements of the file's XML are
# counted before a part is read (with expat, the parser openpyxl uses), by what the reader does with
# them rather than by the part they are in (the file names its parts itself):
# - a shared string (`si`): one for each of the MAX_COLUMNS + 1 cells of each row read, and a
#   little room for other sheets' strings (the template's instructions);
# - a cell (any child of a `row`) or a row: one for each of the MAX_COLUMNS + 1 columns of every
#   row the reader may scan (blank rows count) and one for the row itself, since Excel keeps the
#   empty cells of a formatted range; and at most MAX_ROW_CELLS in one row, which a single row of
#   millions of cells hits at once;
# - what is not in a string or a row (styles, theme, workbook, relationships): OTHER_ELEMENTS,
#   room for the 64,000 cell formats Excel allows at most;
# - all of these together with what is inside strings and rows (values, rich-text runs): the cells
#   above and ELEMENTS_PER_STRING for each string. A full sheet with every text different (each a
#   string, its text, its cell and the cell's value) takes under half of it.
# The slowest file found within all these limits takes a little over two seconds of processor time
# with the default number of rows.
STRINGS_SLACK = 1_000
MAX_ROW_CELLS = 1024
ELEMENTS_PER_STRING = 4
OTHER_ELEMENTS = 200_000
# The comments and processing instructions of the workbook. At each one ElementTree joins again all
# the text before it, so the time is their number times that text: 400,000 between single letters
# took two seconds, 1,000 in 16 MB of text ten. Spreadsheet programs write almost none.
MAX_COMMENTS = 100
# A namespace's name is built again for every element and attribute that is in it, so it is kept
# short (those of Office files are under 100 characters).
MAX_NAMESPACE_CHARS = 255
# The different names of elements and attributes in one part, and as many namespace prefixes. The
# parsers keep each name, with its namespace, until the part is read: a 760 KB file with 370,000
# took a gigabyte of memory. A real part has at most a few hundred.
MAX_NAMES = 1_000
# The longest attribute value of a part that is read. openpyxl hashes a protection password in time
# quadratic in its length, and other code may do as badly with other attributes, so none may be
# long. The longest a spreadsheet program writes are the ranges of a conditional format (at most
# 8192, like `XFD1048575:XFD1048576`); a link repeats its cell's text (at most 32,767 characters),
# and those of a protected sheet are under 100.
MAX_ATTRIBUTE_CHARS = 8192 * 22
# All the attributes of the workbook: for each its name (with its namespace), its value and
# ATTRIBUTE_CHARS more, since an empty one costs time too. 64,000 cell formats with every
# attribute and every cell the reader may scan come to about two thirds of it.
MAX_ALL_ATTRIBUTES_CHARS = 24_000_000
ATTRIBUTE_CHARS = 8
# The longest piece of XML the parser may hold unfinished: a tag with its attributes, or a comment.
# It has to be in memory whole before anything above can count it. Room for one attribute of
# MAX_ATTRIBUTE_CHARS, or a cell's text with every character escaped.
MAX_TAG_BYTES = 512 * 1024
# Whether a number format is a date is read from its text, in time quadratic in its brackets.
# Excel allows 255 characters and some 250 formats; copied workbooks gather more.
MAX_FORMAT_CHARS = 255
MAX_FORMATS = 5_000
# How many of the workbook's sheets are looked at to find the first one with cells (chart sheets may
# come before it). Each one's address is resolved again, and may be MAX_ATTRIBUTE_CHARS long.
MAX_SHEETS = 250
SCAN_CHUNK_BYTES = 64 * 1024
# Parts of a workbook that have no place in a product list: macros, links to other files and
# embedded objects can run code or fetch things. A workbook that has one is refused.
FORBIDDEN_PARTS = ("xl/vbaProject.bin", "xl/externalLinks/", "xl/embeddings/", "xl/activeX/")
XLSX_MAGIC = b"PK\x03\x04"

# Python's csv module refuses a field longer than this (default 128 KiB): lower, and the same
# order of magnitude as MAX_CELL_CHARS.
csv.field_size_limit(MAX_CELL_CHARS * 2)


@dataclass(frozen=True)
class Cell:
    value: object
    # An `.xlsx` cell that holds a formula (its text starts with `=`). Never true for CSV.
    formula: bool = False


@dataclass(frozen=True)
class SheetRow:
    # The row number in the spreadsheet: the header is row 1, the first data row is row 2.
    number: int
    cells: dict[str, Cell]


@dataclass(frozen=True)
class Sheet:
    format: str  # "csv" or "xlsx"
    rows: list[SheetRow]
    # Columns in the file that are not known and were left out. Their content is never read.
    ignored_columns: list[str]


def invalid_file(message: str) -> ApiError:
    return ApiError(422, "invalid_file", message)


def column_name(value: object) -> str:
    """`Product name`, `product-name` and `MRP (optional)` are read as `product_name` and `mrp`,
    as the portal reads them."""
    text = str(value if value is not None else "").lower().replace("(optional)", "")
    return re.sub(r"[^a-z0-9]+", "_", text).strip("_")


def is_blank(cells: list[Cell]) -> bool:
    return all(
        cell.value is None or (isinstance(cell.value, str) and not cell.value.strip())
        for cell in cells
    )


def read_sheet(
    data: bytes,
    *,
    max_rows: int,
    known: Collection[str],
    required: Sequence[str],
    check_header: Callable[[list[str]], None] | None = None,
) -> Sheet:
    """The first sheet of an `.xlsx` or the whole `.csv`, as rows keyed by column name.

    `known` are the column names that are read (others are listed as ignored) and `required` the
    ones the header must contain, named in that order when missing. `check_header` sees the
    column names first, to refuse a file with its own message. Raises `ApiError` (422) for a file
    that cannot be used.
    """
    if data.startswith(XLSX_MAGIC):
        file_format, records = "xlsx", _read_xlsx(data, max_rows)
    else:
        file_format, records = "csv", _read_csv(data, max_rows)
    if not records:
        raise invalid_file("The file is empty. The first row must be the column names")
    header_number, header = records[0]
    if header_number != 1:
        raise invalid_file("The first row must be the column names")
    # Blank cells at the end of a row (an .xlsx pads every row to a fixed width) are not columns.
    width = max((i + 1 for i, cell in enumerate(header) if not is_blank([cell])), default=0)
    if width > MAX_COLUMNS:
        raise invalid_file(f"The file has more than {MAX_COLUMNS} columns")

    names = [column_name(cell.value) for cell in header]
    if check_header is not None:
        check_header(names)
    wanted = set(known)
    seen: dict[str, int] = {}
    for index, name in enumerate(names):
        if name in wanted:
            if name in seen:
                raise ApiError(422, "duplicate_columns", f"The column {name} appears twice")
            seen[name] = index
    missing = [name for name in required if name not in seen]
    if missing:
        raise ApiError(422, "missing_columns", "The file has no column named " + ", ".join(missing))
    if len(records) == 1:
        raise invalid_file("It has the column names but no products. Add one row for each product")
    ignored = [
        str(cell.value).strip()
        for name, cell in zip(names, header, strict=False)
        if name not in wanted and not is_blank([cell])
    ]
    rows = [
        SheetRow(
            number,
            {
                name: (cells[index] if index < len(cells) else Cell(None))
                for name, index in seen.items()
            },
        )
        for number, cells in records[1:]
    ]
    # Every cell is short enough by now, but one long text can be repeated in all of them.
    text_chars = sum(
        len(cell.value)
        for row in rows
        for cell in row.cells.values()
        if isinstance(cell.value, str)
    )
    if text_chars > max_rows * MAX_ROW_CHARS:
        raise invalid_file(
            "The cells of this file hold far more text than a product list. Shorten the long texts "
            "or split the file"
        )
    return Sheet(file_format, rows, ignored)


# --- CSV ---------------------------------------------------------------------------------


def _read_csv(data: bytes, max_rows: int) -> list[tuple[int, list[Cell]]]:
    if b"\x00" in data:
        raise invalid_file("This is not a CSV file (it holds binary data)")
    try:
        text = data.decode("utf-8-sig")
    except UnicodeDecodeError as error:
        raise invalid_file("Save the file as CSV UTF-8 (the text is not valid UTF-8)") from error
    first_line = text.split("\n", 1)[0]
    # Excel in some countries writes `;` between the columns, and a tab for "text".
    delimiter = max(",;\t", key=first_line.count)
    reader = csv.reader(io.StringIO(text, newline=""), delimiter=delimiter, strict=True)
    scan_limit = _scan_limit(max_rows)
    records: list[tuple[int, list[Cell]]] = []
    data_rows = 0
    try:
        for number, record in enumerate(reader, start=1):
            if number > scan_limit:
                raise _too_many_rows(max_rows)
            if len(record) > MAX_COLUMNS:
                raise invalid_file(f"The file has more than {MAX_COLUMNS} columns")
            cells = [Cell(value[: MAX_CELL_CHARS + 1]) for value in record]
            if number > 1:
                if is_blank(cells):
                    continue
                data_rows += 1
                if data_rows > max_rows:
                    raise _too_many_rows(max_rows)
            records.append((number, cells))
    except csv.Error as error:
        if "field larger" in str(error):
            raise invalid_file(
                f"A cell is longer than {MAX_CELL_CHARS * 2} characters. Shorten it"
            ) from error
        raise invalid_file(f"The CSV could not be read: {error}") from error
    return records


# --- XLSX --------------------------------------------------------------------------------


def _no_warning(*_: object) -> None:
    pass


# openpyxl warns about every date it cannot read. Python keeps the text of each different warning
# for as long as the process runs, and that text quotes the file (openpyxl is pinned in
# requirements.txt).
_reader.warn = _no_warning

TEXT_TAG = f"{{{SHEET_MAIN_NS}}}t"
RUN_TAG = f"{{{SHEET_MAIN_NS}}}r"
STRING_TAG = f"{{{SHEET_MAIN_NS}}}si"
# The namespaces of Excel's "Strict Open XML Spreadsheet", which openpyxl cannot read.
STRICT_TAG_PREFIX = "{http://purl.oclc.org/ooxml/"


class _RowParser(WorkSheetParser):  # type: ignore[misc]  # untyped library
    """openpyxl's reading of cells, and nothing else of the sheet."""

    def parse(self) -> Iterator[tuple[int, list[dict[str, Any]]]]:
        for _, element in iterparse(self.source):
            if element.tag == ROW_TAG:
                row = self.parse_row(element)
                element.clear()
                yield row

    def parse_cell(self, element: Element) -> dict[str, Any]:
        # openpyxl builds a font for every run of rich text.
        inline = element.find(INLINE_STRING) if element.get("t") == "inlineStr" else None
        text = None
        if inline is not None:
            text = _plain_text(inline)
            inline.clear()
        cell: dict[str, Any] = super().parse_cell(element)
        if text is not None and cell["data_type"] == "s":
            cell["value"] = text
        return cell

    def parse_formula(self, element: object) -> str:
        """openpyxl translates a shared formula again for every cell that uses it, with a tokenizer
        that is quadratic in brackets: a 12 KB file took 50 seconds. A formula cell is refused
        whatever it says, so only the fact is kept."""
        return "="


def _plain_text(node: Element) -> str:
    """The text of a string without its formatting."""
    return "".join(part.findtext(TEXT_TAG) or "" for part in (node, *node.findall(RUN_TAG)))


def _local_name(element: Element) -> str:
    return element.tag.rpartition("}")[2]


def _shared_strings(parts: "_Parts", name: str) -> list[str]:
    strings = []
    with parts.open(name) as part:
        for _, element in iterparse(part):
            if element.tag == STRING_TAG:
                # Excel escapes an underscore that could be read as an escape, as openpyxl knows.
                text = _plain_text(element).replace("x005F_", "")
                # One long text can be in every cell. It is cut off here, once (cut off in each cell
                # it would be copied for each), and emptied if it is blank, which takes reading it
                # to its end to see.
                text = text[: MAX_CELL_CHARS + 1]
                strings.append(text if text.strip() else "")
                element.clear()
    return strings


def _date_styles(parts: "_Parts") -> tuple[set[int], set[int]]:
    """The cell formats (by index) that show a number as a date or time, and as a duration."""
    dates: set[int] = set()
    durations: set[int] = set()
    try:
        styles = fromstring(parts.read(ARC_STYLE))
    except KeyError:
        return dates, durations
    # By the text of the number: numbers can be chosen to collide in a dict, text cannot.
    codes: dict[str, str | None] = {}
    formats: list[Element] = []
    for group in styles:
        if _local_name(group) == "numFmts":
            codes.update(
                (fmt.get("numFmtId", ""), fmt.get("formatCode"))
                for fmt in group
                if _local_name(fmt) == "numFmt"  # those the size checks count
            )
        elif _local_name(group) == "cellXfs":
            formats = [fmt for fmt in group if _local_name(fmt) == "xf"]
    kinds: dict[str, tuple[bool, bool]] = {}
    for index, cell_format in enumerate(formats):
        number = cell_format.get("numFmtId", "0")
        if number not in kinds:
            code = codes[number] if number in codes else builtin_format_code(int(number))
            kinds[number] = (is_date_format(code), is_timedelta_format(code))
        date, duration = kinds[number]
        if date:
            dates.add(index)
        if duration:
            durations.add(index)
    return dates, durations


def _first_worksheet(parts: "_Parts", workbook_name: str) -> tuple[str | None, bool]:
    """The name of the first worksheet's part, and whether the workbook counts days from 1904."""
    rels_name = get_rels_path(workbook_name)
    relationships = {rel.get("Id"): rel for rel in fromstring(parts.read(rels_name))}
    from_1904 = False
    sheets: list[Element] = []
    workbook = fromstring(parts.read(workbook_name))
    if workbook.tag.startswith(STRICT_TAG_PREFIX):
        raise invalid_file(
            "This file is saved as Strict Open XML. Save it as Excel Workbook (.xlsx) or as CSV"
        )
    for element in workbook:
        if _local_name(element) == "workbookPr":
            from_1904 = element.get("date1904", "0") not in ("", "0", "f", "false")
        elif _local_name(element) == "sheets":
            sheets = list(element)
    # Each relationship is worked through once, however many sheets name it: one long target or
    # type, gone through again for every sheet, took seconds.
    tried: set[str] = set()
    for sheet in sheets[:MAX_SHEETS]:
        rel_id = sheet.get(f"{{{REL_NS}}}id")
        if not rel_id or rel_id in tried:
            continue
        tried.add(rel_id)
        rel = relationships[rel_id]
        target = rel.get("Target", "")
        if target.startswith("/"):
            name = target[1:]
        else:
            name = posixpath.normpath(posixpath.join(posixpath.dirname(workbook_name), target))
        if name in parts.names and "chartsheet" not in rel.get("Type", ""):
            return name, from_1904
    return None, from_1904


def _xlsx_rows(parts: "_Parts") -> Iterator[list[dict[str, Any]]]:
    """The cells of each row of the first worksheet, with an empty list for a row that is not in
    the file (it leaves blank rows out)."""
    names: dict[str | None, str] = {}
    for part_type in fromstring(parts.read(ARC_CONTENT_TYPES)):
        if _local_name(part_type) == "Override":
            names.setdefault(part_type.get("ContentType"), part_type.get("PartName", "")[1:])
        else:  # some programs state the workbook's type as the default for all XML
            names.setdefault(f"default {part_type.get('ContentType')}", ARC_WORKBOOK)
    types = [XLTM, XLTX, XLSM, XLSX]
    found = [names[key] for key in (*types, *(f"default {t}" for t in types)) if key in names]
    if not found:
        raise invalid_file("This is not a valid .xlsx file")
    sheet_name, from_1904 = _first_worksheet(parts, found[0])
    if sheet_name is None:
        raise invalid_file("The workbook has no sheets")
    strings = _shared_strings(parts, names[SHARED_STRINGS]) if SHARED_STRINGS in names else []
    dates, durations = _date_styles(parts)
    with parts.open(sheet_name) as source:
        parser = _RowParser(
            source,
            strings,
            epoch=CALENDAR_MAC_1904 if from_1904 else CALENDAR_WINDOWS_1900,
            date_formats=dates,
            timedelta_formats=durations,
        )
        expected = 1
        for number, cells in parser.parse():
            while expected < number:
                expected += 1
                yield []
            if number == expected:
                expected += 1
                yield cells


def _check_zip(data: bytes) -> None:
    try:
        archive = zipfile.ZipFile(io.BytesIO(data))
    except zipfile.BadZipFile as error:
        raise invalid_file("This is not a valid .xlsx file") from error
    with archive:
        entries = archive.infolist()
        if len(entries) > MAX_ZIP_ENTRIES:
            raise invalid_file("This .xlsx file holds too many parts")
        names = {entry.filename for entry in entries}
        if "xl/workbook.xml" not in names or "[Content_Types].xml" not in names:
            raise invalid_file("This is not a valid .xlsx file")
        if any(name.startswith(FORBIDDEN_PARTS) for name in names):
            raise invalid_file(
                "This workbook has macros, links to other files or embedded objects. "
                "Save a plain .xlsx (or a CSV) with the values only"
            )
        # Spreadsheet programs only store or deflate. For these two zipfile never unpacks more than
        # an entry's stated size (the CRC check fails instead), so the stated sizes can be trusted
        # below; for bzip2 and LZMA that depends on the Python version.
        if any(
            entry.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED)
            for entry in entries
        ):
            raise invalid_file("This .xlsx file is not a normal spreadsheet")
        if sum(entry.file_size for entry in entries) > MAX_UNPACKED_BYTES or any(
            entry.file_size > MAX_PART_BYTES for entry in entries
        ):
            raise invalid_file("This .xlsx file is far too large once unpacked")
        for entry in entries:
            packed = max(entry.compress_size, 1)
            if entry.file_size > 1024 * 1024 and entry.file_size / packed > MAX_COMPRESSION_RATIO:
                raise invalid_file("This .xlsx file is not a normal spreadsheet")


class _ElementCount:
    """Counts the elements of a workbook's XML by what the reader does with them, and refuses the
    file past what a full, heavily formatted sheet holds (see MAX_ROW_CELLS and the budgets)."""

    def __init__(self, max_rows: int) -> None:
        strings = (max_rows + 1) * (MAX_COLUMNS + 1) + STRINGS_SLACK
        cells = _scan_limit(max_rows) * (MAX_COLUMNS + 2)
        self.max_strings, self.max_cells = strings, cells
        self.strings_left, self.cells_left = strings, cells
        self.elements_left = max(ELEMENTS_PER_STRING * strings + cells, OTHER_ELEMENTS)
        self.other_left = OTHER_ELEMENTS
        self.attributes_left = MAX_ALL_ATTRIBUTES_CHARS
        self.number_formats = 0
        self.comments_left = MAX_COMMENTS
        self.new_part()

    def new_part(self) -> None:
        self.depth = 0
        self.names: set[str] = set()
        self.prefixes: set[str | None] = set()
        # The open `row` elements ([depth, cells so far]) and `si` elements (depth), innermost
        # last. The reader takes them wherever they are, so nesting them hides nothing.
        self.rows: list[list[int]] = []
        self.strings: list[int] = []
        self.format_depth: int | None = None

    def namespace(self, prefix: str | None, uri: str | None) -> None:
        self.prefixes.add(prefix)
        too_long = uri is not None and len(uri) > MAX_NAMESPACE_CHARS
        if too_long or len(self.prefixes) > MAX_NAMES:
            raise invalid_file("This .xlsx file is not a normal spreadsheet")

    def start(self, name: str, attributes: list[str]) -> None:
        # With a namespace separator, expat names an element "<namespace>}<local name>".
        self.depth += 1
        self.names.add(name)
        if attributes:
            self.names.update(attributes[::2])
            self._count_attributes(attributes)
        if len(self.names) > MAX_NAMES:
            raise invalid_file("This .xlsx file is not a normal spreadsheet")
        # A number format may have no children (a real one is empty).
        if self.format_depth == self.depth - 1:
            raise invalid_file("This .xlsx file is not a normal spreadsheet")
        if name.endswith("numFmt"):
            self._count_format(attributes)
        is_cell = bool(self.rows) and self.rows[-1][0] == self.depth - 1
        is_row = name.endswith("}row")
        if is_cell or is_row:
            self.cells_left -= 1
        if is_cell:
            # A child of a row: openpyxl parses it as a cell, whatever its name.
            row = self.rows[-1]
            row[1] += 1
            if row[1] > MAX_ROW_CELLS:
                raise invalid_file(
                    f"A row of this sheet has more than {MAX_ROW_CELLS} cells, formatted empty "
                    "ones included. Delete the empty columns beside your products (or save the "
                    "sheet as CSV)"
                )
        if self.cells_left < 0:
            raise invalid_file(
                f"This sheet has more than {self.max_cells} cells, formatted empty ones "
                "included. Delete the empty rows and columns below and beside your products "
                "(or save the sheet as CSV)"
            )
        if is_row:
            self.rows.append([self.depth, 0])
        elif name.endswith("}si"):
            self.strings.append(self.depth)
            self.strings_left -= 1
            if self.strings_left < 0:
                raise invalid_file(
                    f"This workbook holds more than {self.max_strings} different texts. Keep "
                    "only the product sheet in the file (or save it as CSV)"
                )
        if not self.rows and not self.strings:
            self.other_left -= 1
            if self.other_left < 0:
                raise _formatting_too_large()
        self.piece()

    def piece(self) -> None:
        """An element, or a CDATA section: the parser stops at each of those too."""
        self.elements_left -= 1
        if self.elements_left < 0:
            raise invalid_file(
                "This workbook holds far more than a product list. Keep only the product sheet in "
                "the file and delete the empty rows and columns below and beside your products "
                "(or save it as CSV)"
            )

    def _count_attributes(self, attributes: list[str]) -> None:
        # The names and values of one element, in turn.
        lengths = list(map(len, attributes))
        self.attributes_left -= sum(lengths) + ATTRIBUTE_CHARS * (len(lengths) // 2)
        if max(lengths) > MAX_ATTRIBUTE_CHARS or self.attributes_left < 0:
            raise invalid_file("This .xlsx file is not a normal spreadsheet")

    def _count_format(self, attributes: list[str]) -> None:
        self.format_depth = self.depth
        self.number_formats += 1
        if self.number_formats > MAX_FORMATS or any(
            len(value) > MAX_FORMAT_CHARS for value in attributes[1::2]
        ):
            raise _formatting_too_large()

    def end(self, _name: str) -> None:
        if self.format_depth == self.depth:
            self.format_depth = None
        if self.rows and self.rows[-1][0] == self.depth:
            self.rows.pop()
        if self.strings and self.strings[-1] == self.depth:
            self.strings.pop()
        self.depth -= 1

    def comment(self, *_: str) -> None:
        self.comments_left -= 1
        if self.comments_left < 0:
            raise invalid_file("This .xlsx file is not a normal spreadsheet")

    def doctype(self, *_: object) -> None:
        # A spreadsheet never declares a DTD; entity tricks start with one, and expat would expand
        # them here, before defusedxml sees the part.
        raise invalid_file("This .xlsx file is not a normal spreadsheet")


class _Parts:
    """The parts of the workbook that are read, each counted before the reader gets it. The others
    (pictures, themes, more sheets) are never unpacked, so what they hold does not matter.

    The file says which part is which. One that is to be two things at once would be parsed twice,
    and no spreadsheet program writes one."""

    def __init__(self, archive: zipfile.ZipFile, max_rows: int) -> None:
        self.archive = archive
        self.names = set(archive.namelist())
        self.count = _ElementCount(max_rows)
        self.opened: set[str] = set()
        self.other_bytes_left = MAX_OTHER_BYTES

    def open(self, name: str) -> IO[bytes]:
        """Raises `KeyError` for a part that is not in the file."""
        entry = self.archive.getinfo(name)
        if name in self.opened:
            raise invalid_file("This .xlsx file is not a normal spreadsheet")
        self.opened.add(name)
        try:
            self._count_elements(entry)
        except ApiError:
            raise
        except Exception as error:  # zipfile and zlib raise many types for a damaged entry
            raise invalid_file("This is not a valid .xlsx file") from error
        return self.archive.open(entry)

    def read(self, name: str) -> bytes:
        """All of a part that is neither the sheet nor the strings."""
        self.other_bytes_left -= self.archive.getinfo(name).file_size
        if self.other_bytes_left < 0:
            raise _formatting_too_large()
        with self.open(name) as part:
            return part.read()

    def _count_elements(self, entry: zipfile.ZipInfo) -> None:
        count = self.count
        count.new_part()
        # The separator ElementTree (openpyxl's parser) uses: expat refuses a namespace that
        # holds it, and a count that stopped where openpyxl reads on would count nothing.
        parser = expat.ParserCreate(namespace_separator="}")
        parser.ordered_attributes = True
        parser.StartNamespaceDeclHandler = count.namespace
        parser.StartElementHandler = count.start
        parser.EndElementHandler = count.end
        parser.StartDoctypeDeclHandler = count.doctype
        parser.CommentHandler = count.comment
        parser.ProcessingInstructionHandler = count.comment
        parser.StartCdataSectionHandler = count.piece
        with self.archive.open(entry) as part:
            size = tag_start = 0
            try:
                while chunk := part.read(SCAN_CHUNK_BYTES):
                    parser.Parse(chunk, False)
                    size += len(chunk)
                    # -1 when expat put off reading an unfinished tag until it has more of it.
                    tag_start = max(tag_start, parser.CurrentByteIndex)
                    if size - tag_start > MAX_TAG_BYTES:
                        raise invalid_file("This .xlsx file is not a normal spreadsheet")
                parser.Parse(b"", True)
            except expat.ExpatError:
                # Not XML (an image), or broken XML, which openpyxl stops reading at the same place.
                pass


def _read_xlsx(data: bytes, max_rows: int) -> list[tuple[int, list[Cell]]]:
    _check_zip(data)
    scan_limit = _scan_limit(max_rows)
    records: list[tuple[int, list[Cell]]] = []
    data_rows = 0
    try:
        archive = zipfile.ZipFile(io.BytesIO(data))
        for number, row in enumerate(_xlsx_rows(_Parts(archive, max_rows)), start=1):
            if number > scan_limit:
                raise _too_many_rows(max_rows)
            cells = [Cell(None)] * (MAX_COLUMNS + 1)
            for cell in row:
                if cell["column"] <= len(cells) and cell["value"] is not None:
                    cells[cell["column"] - 1] = Cell(
                        _limited(cell["value"]), cell["data_type"] == "f"
                    )
            if len(cells) > MAX_COLUMNS and not is_blank(cells[MAX_COLUMNS:]):
                raise invalid_file(f"The file has more than {MAX_COLUMNS} columns")
            if number > 1:
                if is_blank(cells):
                    continue
                data_rows += 1
                if data_rows > max_rows:
                    raise _too_many_rows(max_rows)
            records.append((number, cells))
    except ApiError:
        raise
    except Exception as error:  # an untrusted parser: whatever it raises means "bad file"
        # openpyxl, zipfile, defusedxml and expat raise many different types for a bad file.
        logger.info("rejected an unreadable .xlsx: %s", type(error).__name__)
        raise invalid_file("The .xlsx file could not be read. Is it a valid workbook?") from error
    return records


def _limited(value: object) -> object:
    return value[: MAX_CELL_CHARS + 1] if isinstance(value, str) else value


def _scan_limit(max_rows: int) -> int:
    """How many rows a reader looks at, blank ones included, before it gives up."""
    return max_rows * 5 + 1000


def _formatting_too_large() -> ApiError:
    return invalid_file(
        "This workbook's formatting (its styles and other parts) is far too large. "
        "Copy the product sheet into a new workbook (or save it as CSV)"
    )


def _too_many_rows(max_rows: int) -> ApiError:
    return ApiError(
        422,
        "too_many_rows",
        f"The file has more than {max_rows} rows. Split it into smaller files "
        "(and remove blank rows at the bottom)",
    )
