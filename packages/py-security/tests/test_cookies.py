import pytest

from shazlo_security.cookies import read_cookie

NAME = "__Host-vendor_refresh"


@pytest.mark.parametrize(
    "headers",
    [
        [f"{NAME}=token"],
        [f"theme=dark;  {NAME}=token ;lang=en"],
        ["theme=dark", f"\t{NAME}=token"],  # HTTP/2 may split the header
        [f"{NAME}=token; {NAME}=token"],
    ],
)
def test_reads_the_cookie(headers: list[str]) -> None:
    assert read_cookie(headers, NAME) == "token"


def test_the_value_is_returned_as_sent() -> None:
    assert read_cookie([f'{NAME}="a=b%20"'], NAME) == '"a=b%20"'


@pytest.mark.parametrize("space", ["\xa0", "\x85", "\x1f", "\x0b", "\u3000"])
@pytest.mark.parametrize("position", ["before", "after"])
def test_other_whitespace_is_part_of_the_name(space: str, position: str) -> None:
    name = f"{space}{NAME}" if position == "before" else f"{NAME}{space}"
    assert read_cookie([f"{name}=planted"], NAME) is None
    assert read_cookie([f"{NAME}=token; {name}=planted"], NAME) == "token"
    assert read_cookie([f"{name}=planted; {NAME}=token"], NAME) == "token"


@pytest.mark.parametrize(
    "headers",
    [
        [],
        [""],
        [NAME],
        [f"{NAME.lower()}=planted"],
        [f"x{NAME}=planted"],
        [f"={NAME}=planted"],
        [f"{NAME}=token; {NAME}=planted"],
        [f"{NAME}=token", f"{NAME}=planted"],
    ],
)
def test_anything_else_is_no_cookie(headers: list[str]) -> None:
    assert not read_cookie(headers, NAME)
