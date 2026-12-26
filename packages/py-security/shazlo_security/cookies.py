from collections.abc import Sequence


def read_cookie(headers: Sequence[str], name: str) -> str | None:
    """The value of the cookie called exactly `name` in the request's `Cookie` header lines.

    Not Starlette's `request.cookies`: that trims every kind of whitespace from a name, also the
    non-ASCII kind, which browsers keep as part of it. A cookie the browser did not hold to the
    rules of the `__Host-` prefix would then be read as the prefixed one (ADR 0009). Only the
    space and tab that separate cookies are trimmed here. A name sent with two different values
    counts as absent, because nothing says which one this host set.

    The value is returned as sent: refresh tokens need no quoting.
    """
    pairs = [pair.partition("=") for header in headers for pair in header.split(";")]
    values = {value.strip(" \t") for key, _, value in pairs if key.strip(" \t") == name}
    return values.pop() if len(values) == 1 else None
