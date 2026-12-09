from typing import Annotated

from pydantic import AfterValidator


def without_nul(value: str) -> str:
    """Postgres cannot take a NUL in text: a statement that binds one fails, and the request with
    it (a 500, logged as an unhandled error). Refused at the edge instead, as a 422."""
    if "\x00" in value:
        raise ValueError("must not contain NUL characters")
    return value


# Every request string that reaches SQL: compared, searched or stored.
DatabaseText = Annotated[str, AfterValidator(without_nul)]
