"""The downloadable sample files for the bulk product import (CSV and Excel).

The examples are the portal's (its wizard shows the first one) and are valid, so a vendor can
upload the untouched template to see how the report looks (`mode=validate` writes nothing). The
Excel file has a second sheet with the instructions; the importer only reads the first sheet.
"""

import csv
import io

from openpyxl import Workbook
from openpyxl.styles import Font
from openpyxl.utils import get_column_letter

from vendor_api.services.import_rules import COLUMNS

EXAMPLES: list[list[object]] = [
    [
        "Relaxed Linen Shirt",
        "Men",
        "Shirts",
        "Beige",
        "White",
        1899,
        "S:4, M:6, L:3, XL:0",
        "Relaxed shirt in washed linen with a camp collar. Machine wash cold.",
        "100% linen",
        2499,
    ],
    [
        "Linen Wide-Leg Trousers",
        "Women",
        "Trousers",
        "Beige",
        "",
        1899,
        "28:3, 30:5, 32:4",
        "Relaxed trousers in washed linen with an elastic back.",
        "100% linen",
        "",
    ],
]

INSTRUCTIONS = [
    "One row is one product, with all its sizes in sizes_stock. Keep the first row (the column "
    "names).",
    "Required: product_name, gender (Women, Men or Unisex), product_type, main_colour, "
    "selling_price, sizes_stock, description and material. Optional: other_colours and mrp.",
    "sizes_stock: each size and how many you have, like S:4, M:6, L:3, XL:0. Use 0 for a "
    "sold-out size.",
    "Sizes are XS to 3XL, One size, or a waist size from 26 to 40.",
    "Colours are any colour name, like Rust orange, or a hex code. Separate other colours (up to "
    "2) with commas.",
    "Prices are in rupees, for example 1899 or 899.50. No currency symbols or commas.",
    "The server makes the product codes. Text may not start with = + - or @ (a spreadsheet would "
    "run it as a formula). Do not use formulas: paste values.",
    "Photos are not in the sheet. Products are saved as drafts: add photos in the portal, then "
    "send them for review.",
    "A product whose name you already use is left as it is: an import never changes a product.",
    "Columns the importer does not know are ignored.",
]


def csv_template() -> bytes:
    out = io.StringIO(newline="")
    writer = csv.writer(out)
    writer.writerow(COLUMNS)
    writer.writerows(EXAMPLES)
    # A byte order mark makes Excel open the file as UTF-8; the importer reads it either way.
    return b"\xef\xbb\xbf" + out.getvalue().encode("utf-8")


def xlsx_template(rows: int = 1000) -> bytes:
    workbook = Workbook()
    products = workbook.active
    if products is None:  # a new workbook always has its first sheet
        products = workbook.create_sheet()
    products.title = "Products"
    products.append(list(COLUMNS))
    for row in EXAMPLES:
        products.append(row)
    for cell in products[1]:
        cell.font = Font(bold=True)
        products.column_dimensions[cell.column_letter].width = max(14, len(str(cell.value)) + 4)
    # Kept as text, or Excel reads "28:3" as a time of day.
    sizes = get_column_letter(COLUMNS.index("sizes_stock") + 1)
    for number in range(2, rows + 2):
        products[f"{sizes}{number}"].number_format = "@"
    notes = workbook.create_sheet("Instructions")
    notes.column_dimensions["A"].width = 110
    for line in INSTRUCTIONS:
        notes.append([line])
    out = io.BytesIO()
    workbook.save(out)
    return out.getvalue()
