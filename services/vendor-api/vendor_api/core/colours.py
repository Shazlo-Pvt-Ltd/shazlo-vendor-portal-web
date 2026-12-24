"""Product colours: names only (the portal draws the swatches), tidied as the portal's
`parseColour` does, with its messages (apps/vendor-portal/src/lib/catalog.ts and copy)."""

import re

from pydantic_core import PydanticCustomError

from vendor_api.core.validation import has_hidden_characters, looks_blank

COLOUR_MAX = 32
MAX_OTHER_COLOURS = 2
# The portal's suggested colours, in its spelling; any other name is fine too.
LISTED = [
    "Black",
    "White",
    "Ivory",
    "Beige",
    "Brown",
    "Rust",
    "Maroon",
    "Red",
    "Pink",
    "Peach",
    "Orange",
    "Mustard",
    "Yellow",
    "Olive",
    "Green",
    "Sage",
    "Teal",
    "Blue",
    "Indigo",
    "Navy",
    "Purple",
    "Lavender",
    "Grey",
    "Gold",
    "Silver",
    "Multicolour",
]
_LISTED_BY_KEY = {name.lower(): name for name in LISTED}
_HEX = re.compile(r"#(?:[0-9a-fA-F]{3}){1,2}")

REPEATED = "Other colours should be different from the main colour and from each other."
TOO_MANY = "Choose up to 2 other colours."
NOT_A_NAME = "Enter a colour name, like Rust orange, or a hex code."


def _refuse(kind: str, message: str) -> PydanticCustomError:
    return PydanticCustomError(kind, message)


def tidy_colour(text: str) -> str:
    """A hex code as `#RRGGBB` in capitals, a listed colour in its spelling, any other name with
    single spaces. Raises for text that is neither; `text` must not be empty."""
    if has_hidden_characters(text, multiline=True) or looks_blank(text):
        raise _refuse("hidden_characters", "Remove hidden or control characters from this text.")
    value = " ".join(text.split())
    if value.startswith("#"):
        if not _HEX.fullmatch(value):
            raise _refuse(
                "hex_colour",
                "Enter a hex code as # and 6 digits or letters A to F, like #A4502B.",
            )
        digits = value[1:]
        if len(digits) == 3:
            digits = "".join(d + d for d in digits)
        return f"#{digits.upper()}"
    if len(value) > COLOUR_MAX:
        raise _refuse("colour_too_long", f"Keep the colour name to {COLOUR_MAX} characters.")
    if not any(char.isalpha() for char in value):
        raise _refuse("colour_name", NOT_A_NAME)
    return _LISTED_BY_KEY.get(value.lower(), value)
