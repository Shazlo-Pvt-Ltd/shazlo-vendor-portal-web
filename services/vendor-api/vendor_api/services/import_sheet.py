"""Reads an uploaded `.xlsx` or `.csv` into rows, safely.

The file is hostile until proven otherwise. Everything here is bounded before any row is looked
at: the size (checked by the caller while the body streams in), the unpacked size and shape of an
`.xlsx` (a zip: a small file can unpack to gigabytes) and how many cells and strings its XML holds
(each costs openpyxl time), the number of columns, the length of a cell, and the number of data
rows. An `.xlsx` is read with `openpyxl` in streaming mode, with `defusedxml` installed so XML
entity tricks are refused; macros and external links are refused; formula cells are flagged so the
importer can reject them (a value is wanted, never a formula). Only the first worksheet is opened,
and `openpyxl` is kept from what an import has no use for (other sheets, defined names, document
properties, translating formulas): each of those could be made to run for hours.

Nothing here knows about products: it returns the rows of the first sheet, keyed by column name.
"""

import csv
import io
import logging
import re
import zipfile
from collections.abc import Callable, Collection, Sequence
from dataclasses import dataclass
from xml.parsers import expat

from openpyxl.reader.excel import ExcelReader
from openpyxl.styles.stylesheet import apply_stylesheet
from openpyxl.worksheet import _read_only
from openpyxl.worksheet._reader import WorkSheetParser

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
# leaves room for long descriptions, and bounds what openpyxl holds in memory for one part (it
# keeps every shared string).
MAX_PART_BYTES = 16 * 1024 * 1024
# One entry that unpacks to this many times its packed size (and is not tiny) is a zip bomb.
MAX_COMPRESSION_RATIO = 100
# openpyxl spends tens of microseconds on each shared string and each cell, and reads every shared
# string of the workbook, and every cell of a row, before this module sees the first row: a 700 KB
# file of three million one-letter strings kept a worker busy for minutes. So the elements of the
# file's XML are counted first (with expat, the parser openpyxl uses), by what openpyxl does with
# them rather than by the part they are in (the file names its parts itself):
# - a shared string (`si`): one for each of the MAX_COLUMNS + 1 cells of each row read, and a
#   little room for other sheets' strings (the template's instructions);
# - a cell (any child of a `row`): one for each of the MAX_COLUMNS + 1 columns of every row the
#   reader may scan (blank rows count), since Excel keeps the empty cells of a formatted range;
#   and at most MAX_ROW_CELLS in one row, which a single row of millions of cells hits at once;
# - what is inside strings (rich-text runs cost openpyxl as much as strings) and inside rows, a
#   few elements for each string and each cell;
# - everything else (styles, theme, workbook, relationships): OTHER_ELEMENTS, room for the 64,000
#   cell formats Excel allows at most.
# The slowest file within these limits costs about what a full sheet of real, heavily formatted
# products does.
STRINGS_SLACK = 1_000
MAX_ROW_CELLS = 1024
ELEMENTS_PER_STRING = 4
ELEMENTS_PER_CELL = 3
OTHER_ELEMENTS = 200_000
# A namespace's name is built again for every element that is in it, so it is kept short (those
# of Office files are under 100 characters).
MAX_NAMESPACE_CHARS = 1_000
# openpyxl reads each cell format's number format text (quadratic in its brackets), and every
# number format again for each named style. Excel allows 255 characters and some 250 formats.
MAX_FORMAT_CHARS = 255
MAX_FORMATS_TIMES_STYLES = 5_000_000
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


class _UntranslatedFormulas(WorkSheetParser):  # type: ignore[misc]  # untyped library
    """openpyxl translates a shared formula again for every cell that uses it, with a tokenizer
    that is quadratic in brackets: a 12 KB file took 50 seconds. A formula cell is refused
    whatever it says, so only the fact is kept."""

    def parse_formula(self, element: object) -> str:
        return "="


# The read-only worksheet makes its parser by this name (openpyxl is pinned in requirements.txt).
_read_only.WorkSheetParser = _UntranslatedFormulas


class _FirstSheetReader(ExcelReader):  # type: ignore[misc]  # untyped library
    """openpyxl's reading, cut down to what an import uses. `load_workbook` also reads all of
    every declared sheet that states no size (one sheet can be declared thousands of times) and
    matches defined names with a regex that is quadratic in their length, holding the interpreter
    lock: 22 KB stopped the whole app for a minute."""

    def read(self) -> None:
        self.read_manifest()
        self.read_strings()
        self.read_workbook()
        self.parser.sheets = self._first_worksheet()
        apply_stylesheet(self.archive, self.wb)
        self.read_worksheets()

    def _first_worksheet(self) -> list[object]:
        for sheet, rel in self.parser.find_sheets():
            if rel.target in self.valid_files and "chartsheet" not in rel.Type:
                return [sheet]
        return []


def _check_zip(data: bytes, max_rows: int) -> None:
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
        try:
            _count_elements(archive, entries, max_rows)
        except ApiError:
            raise
        except Exception as error:  # zipfile and zlib raise many types for a damaged entry
            raise invalid_file("This is not a valid .xlsx file") from error


class _ElementCount:
    """Counts the elements of a workbook's XML by what openpyxl does with them, and refuses the
    file past what a full, heavily formatted sheet holds (see MAX_ROW_CELLS and the budgets)."""

    def __init__(self, max_rows: int) -> None:
        strings = (max_rows + 1) * (MAX_COLUMNS + 1) + STRINGS_SLACK
        cells = _scan_limit(max_rows) * (MAX_COLUMNS + 1)
        self.max_strings, self.max_cells = strings, cells
        self.strings_left, self.cells_left = strings, cells
        self.content_left = ELEMENTS_PER_STRING * strings + ELEMENTS_PER_CELL * cells
        self.other_left = OTHER_ELEMENTS
        self.number_formats = 0
        self.named_styles = 0
        self.new_part()

    def new_part(self) -> None:
        self.depth = 0
        # The open `row` elements ([depth, cells so far]) and `si` elements (depth), innermost
        # last. openpyxl takes them wherever they are, so nesting them hides nothing.
        self.rows: list[list[int]] = []
        self.strings: list[int] = []
        self.format_depth: int | None = None

    def namespace(self, _prefix: str | None, uri: str | None) -> None:
        if uri is not None and len(uri) > MAX_NAMESPACE_CHARS:
            raise invalid_file("This .xlsx file is not a normal spreadsheet")

    def start(self, name: str, attributes: dict[str, str]) -> None:
        # With a namespace separator, expat names an element "<namespace>}<local name>".
        self.depth += 1
        self._count_formats(name.rpartition("}")[2], attributes)
        if self.rows and self.rows[-1][0] == self.depth - 1:
            # A child of a row: openpyxl parses it as a cell, whatever its name.
            row = self.rows[-1]
            row[1] += 1
            self.cells_left -= 1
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
        if name.endswith("}row"):
            self.rows.append([self.depth, 0])
        elif name.endswith("}si"):
            self.strings.append(self.depth)
            self.strings_left -= 1
            if self.strings_left < 0:
                raise invalid_file(
                    f"This workbook holds more than {self.max_strings} different texts. Keep "
                    "only the product sheet in the file (or save it as CSV)"
                )
        if self.rows or self.strings:
            self.content_left -= 1
            if self.content_left < 0:
                raise invalid_file(
                    "The cells of this workbook hold far more than a product list. Keep only the "
                    "product sheet in the file (or save it as CSV)"
                )
        else:
            self.other_left -= 1
            if self.other_left < 0:
                raise invalid_file(
                    "This workbook's formatting (its styles and other parts) is far too large. "
                    "Copy the product sheet into a new workbook (or save it as CSV)"
                )

    def _count_formats(self, local_name: str, attributes: dict[str, str]) -> None:
        # openpyxl takes a format's text from a child element as well as from the attribute, so
        # a number format may have no children (a real one is empty).
        if self.format_depth == self.depth - 1:
            raise invalid_file("This .xlsx file is not a normal spreadsheet")
        if local_name == "numFmt":
            self.format_depth = self.depth
            self.number_formats += 1
        elif local_name == "cellStyle":
            self.named_styles += 1
        else:
            return
        if (
            len(attributes.get("formatCode", "")) > MAX_FORMAT_CHARS
            or self.number_formats * self.named_styles > MAX_FORMATS_TIMES_STYLES
        ):
            raise invalid_file(
                "This workbook's formatting (its styles and other parts) is far too large. "
                "Copy the product sheet into a new workbook (or save it as CSV)"
            )

    def end(self, _name: str) -> None:
        if self.format_depth == self.depth:
            self.format_depth = None
        if self.rows and self.rows[-1][0] == self.depth:
            self.rows.pop()
        if self.strings and self.strings[-1] == self.depth:
            self.strings.pop()
        self.depth -= 1

    def doctype(self, *_: object) -> None:
        # A spreadsheet never declares a DTD; entity tricks start with one (defusedxml refuses
        # them in openpyxl too, but only in the parts it reads).
        raise invalid_file("This .xlsx file is not a normal spreadsheet")


def _count_elements(
    archive: zipfile.ZipFile, entries: list[zipfile.ZipInfo], max_rows: int
) -> None:
    """Every entry is counted, whatever its name: openpyxl finds the parts it reads through the
    content types and relationships, which the file itself sets."""
    count = _ElementCount(max_rows)
    for entry in entries:
        count.new_part()
        # The separator ElementTree (openpyxl's parser) uses: expat refuses a namespace that
        # holds it, and a count that stopped where openpyxl reads on would count nothing.
        parser = expat.ParserCreate(namespace_separator="}")
        parser.StartNamespaceDeclHandler = count.namespace
        parser.StartElementHandler = count.start
        parser.EndElementHandler = count.end
        parser.StartDoctypeDeclHandler = count.doctype
        with archive.open(entry) as part:
            try:
                while chunk := part.read(SCAN_CHUNK_BYTES):
                    parser.Parse(chunk, False)
                parser.Parse(b"", True)
            except expat.ExpatError:
                # Not XML (an image), or broken XML, which openpyxl stops reading at the same place.
                continue


def _read_xlsx(data: bytes, max_rows: int) -> list[tuple[int, list[Cell]]]:
    _check_zip(data, max_rows)
    scan_limit = _scan_limit(max_rows)
    records: list[tuple[int, list[Cell]]] = []
    data_rows = 0
    workbook = None
    try:
        # read_only streams the sheet; keep_links=False never opens external workbooks;
        # data_only=False keeps formulas visible (as data_type "f") so they can be refused.
        reader = _FirstSheetReader(
            io.BytesIO(data), read_only=True, data_only=False, keep_links=False
        )
        reader.read()
        workbook = reader.wb
        if not workbook.worksheets:
            raise invalid_file("The workbook has no sheets")
        sheet = workbook.worksheets[0]
        for number, row in enumerate(sheet.iter_rows(max_col=MAX_COLUMNS + 1), start=1):
            if number > scan_limit:
                raise _too_many_rows(max_rows)
            cells = [
                Cell(_limited(getattr(cell, "value", None)), getattr(cell, "data_type", "n") == "f")
                for cell in row
            ]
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
    finally:
        if workbook is not None:
            workbook.close()
    return records


def _limited(value: object) -> object:
    return value[: MAX_CELL_CHARS + 1] if isinstance(value, str) else value


def _scan_limit(max_rows: int) -> int:
    """How many rows a reader looks at, blank ones included, before it gives up."""
    return max_rows * 5 + 1000


def _too_many_rows(max_rows: int) -> ApiError:
    return ApiError(
        422,
        "too_many_rows",
        f"The file has more than {max_rows} rows. Split it into smaller files "
        "(and remove blank rows at the bottom)",
    )
