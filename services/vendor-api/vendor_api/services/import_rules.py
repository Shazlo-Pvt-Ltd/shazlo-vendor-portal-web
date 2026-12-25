"""The words the bulk import reads and the sentences it answers with: the portal's lists and copy
(`apps/vendor-portal/src/lib/catalog.ts` and `src/copy/catalog.ts`). The wizard shows these
messages as they are, so change both together."""

import re
import unicodedata

# The template's columns, in order (requirements PDF, section 4).
COLUMNS = (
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
OPTIONAL_COLUMNS = ("other_colours", "mrp")
REQUIRED = tuple(column for column in COLUMNS if column not in OPTIONAL_COLUMNS)

# The column's name in "Required. Add the ...".
LABELS = {
    "gender": "gender",
    "product_type": "product type",
    "main_colour": "main colour",
    "selling_price": "selling price",
    "description": "description",
    "material": "material",
}

PRODUCT_TYPES = (
    "Kurtas",
    "Kurtis",
    "Sarees",
    "Lehengas",
    "Dupattas",
    "Stoles",
    "Shirts",
    "T-shirts",
    "Tops",
    "Dresses",
    "Co-ords",
    "Skirts",
    "Jeans",
    "Trousers",
    "Palazzos",
    "Jackets",
    "Blazers",
)
_TYPE_ALIASES = {
    "kurta": "Kurtas",
    "kurta set": "Kurtas",
    "anarkali": "Kurtas",
    "kurti": "Kurtis",
    "tunic": "Kurtis",
    "saree": "Sarees",
    "sari": "Sarees",
    "lehenga": "Lehengas",
    "lehenga choli": "Lehengas",
    "ghagra": "Lehengas",
    "dupatta": "Dupattas",
    "stole": "Stoles",
    "scarf": "Stoles",
    "shawl": "Stoles",
    "shirt": "Shirts",
    "overshirt": "Shirts",
    "tshirt": "T-shirts",
    "t shirt": "T-shirts",
    "tee": "T-shirts",
    "top": "Tops",
    "blouse": "Tops",
    "dress": "Dresses",
    "co ord": "Co-ords",
    "coord": "Co-ords",
    "co ord set": "Co-ords",
    "skirt": "Skirts",
    "jean": "Jeans",
    "denim": "Jeans",
    "trouser": "Trousers",
    "pant": "Trousers",
    "pants": "Trousers",
    "palazzo": "Palazzos",
    "jacket": "Jackets",
    "nehru jacket": "Jackets",
    "blazer": "Blazers",
}
_GENDERS = {
    "women": "women",
    "woman": "women",
    "female": "women",
    "ladies": "women",
    "womens": "women",
    "men": "men",
    "man": "men",
    "male": "men",
    "gents": "men",
    "mens": "men",
    "unisex": "unisex",
    "all": "unisex",
    "both": "unisex",
}
_LETTER_SIZES = ("XS", "S", "M", "L", "XL", "XXL", "3XL")
ONE_SIZE = "One size"
# Every size, in the order sizes are listed everywhere.
ALL_SIZES = (*_LETTER_SIZES, ONE_SIZE, *(str(n) for n in range(26, 41)))
_SIZE_ALIASES = {
    "2XL": "XXL",
    "XXXL": "3XL",
    "ONE SIZE": ONE_SIZE,
    "ONESIZE": ONE_SIZE,
    "FREE SIZE": ONE_SIZE,
    "FREESIZE": ONE_SIZE,
    "OS": ONE_SIZE,
}
# "S:4": a colon, "=" or "-" between the size and its stock (plain digits). Matched only against
# text with single spaces: a long run of them would make it try every way to split the run.
_SIZE_AND_STOCK = re.compile(r"(.+?)\s*[:=-]\s*([0-9]{1,5})", re.DOTALL)

SIZES_EMPTY = "Required. Write each size and its stock, like S:4, M:6, L:3."
MRP_BELOW_PRICE = "The MRP must be at least the selling price."
OTHER_COLOURS_MAX = "Add up to 2 other colours, separated by commas."
OTHER_COLOURS_REPEAT = "Other colours should be different from the main colour and from each other."
NAME_REQUIRED = "Required. Add a product name."
# A message quotes what was typed, but never pages of it.
_QUOTED_CHARS = 60


def quoted(value: str) -> str:
    return value if len(value) <= _QUOTED_CHARS else f"{value[:_QUOTED_CHARS]}…"


def required(column: str) -> str:
    return f"Required. Add the {LABELS[column]}."


def name_repeated(row: int) -> str:
    return (
        f"This product name is also on row {row}. Use one row per product, with all its sizes in "
        "Sizes and stock."
    )


def gender_unknown(value: str) -> str:
    return f'"{quoted(value)}" is not a gender we list. Use Women, Men or Unisex.'


def type_unknown(value: str) -> str:
    closest = closest_product_type(value)
    hint = f" Closest match: {closest}." if closest else ""
    return f'"{quoted(value)}" is not a product type we list.{hint}'


def colour_unreadable(value: str, fix: str) -> str:
    return f'Could not read "{quoted(value)}" as a colour. {fix}'


def price_unreadable(value: str) -> str:
    return f'Must be a number above 0, like 1299. Found "{quoted(value)}".'


def sizes_format(part: str) -> str:
    return f'Could not read "{quoted(part)}". Write each size and its stock, like S:4, M:6, L:3.'


def size_unknown(size: str) -> str:
    return (
        f'"{quoted(size)}" is not a size we list. Use XS to 3XL, One size, or a waist size from '
        "26 to 40."
    )


def size_repeated(size: str) -> str:
    return f"{size} is listed twice. Write each size once."


def _simplify(text: str) -> str:
    folded = unicodedata.normalize("NFKD", text.lower())
    return re.sub(r"[^a-z0-9]+", " ", folded).strip()


def match_gender(text: str) -> str | None:
    return _GENDERS.get(_simplify(text).replace(" ", ""))


def _singular(word: str) -> str:
    return word.removesuffix("s")


# The listed types by their simplified name and its singular, worked out once: the closest match
# below asks for every word of a cell.
_TYPES = {_simplify(listed): listed for listed in PRODUCT_TYPES}
_TYPES_SINGULAR = {_singular(name): listed for name, listed in _TYPES.items()}


def _match_simplified(value: str) -> str | None:
    singular = _singular(value)
    return (
        _TYPES.get(value)
        or _TYPE_ALIASES.get(value)
        or _TYPE_ALIASES.get(singular)
        or _TYPES_SINGULAR.get(singular)
    )


def match_product_type(text: str) -> str | None:
    """ "kurta", "T shirt", "co-ord set" as the listed product type; None when nothing matches."""
    return _match_simplified(_simplify(text))


def closest_product_type(text: str) -> str | None:
    """The first listed type that shares a word with text that is not one."""
    for word in _simplify(text).split():
        found = _match_simplified(_singular(word))
        if found:
            return found
    return None


def match_size(text: str) -> str | None:
    value = " ".join(text.upper().split())
    if value in ALL_SIZES:
        return value
    return _SIZE_ALIASES.get(value)


class SizesError(ValueError):
    """What is wrong with a "sizes and stock" cell, in the screen's words."""


def parse_sizes_stock(text: str) -> list[tuple[str, int]]:
    """ "S:4, M:6, L:3, XL:0" as sizes with their stock, in size order. A sold-out size is kept."""
    parts = [" ".join(part.split()) for part in re.split(r"[,;]", text) if part.strip()]
    if not parts:
        raise SizesError(SIZES_EMPTY)
    sizes: dict[str, int] = {}
    for part in parts:
        found = _SIZE_AND_STOCK.fullmatch(part)
        if not found:
            raise SizesError(sizes_format(part))
        size = match_size(found[1])
        if size is None:
            raise SizesError(size_unknown(found[1]))
        if size in sizes:
            raise SizesError(size_repeated(size))
        sizes[size] = int(found[2])
    return sorted(sizes.items(), key=lambda item: ALL_SIZES.index(item[0]))


def name_key(name: str) -> str:
    """Two names that a seller would call the same: letter case and spacing do not count."""
    return " ".join(unicodedata.normalize("NFC", name).split()).casefold()
