"""Exceptions as text for the logs, without the data a database error quotes.

Postgres describes a failed statement with the values in it: the whole row of a failed check, the
key that already exists, the text that is no number. The drivers put that in the exception's
message, and SQLAlchemy repeats it (`hide_parameters` leaves out only its own copy). So a database
error is logged as its type, SQLSTATE, table, column and constraint, with its stack, and never by
its message.

The errors a database error came from quote the value too (a driver's codec: "invalid UUID '...'"),
and so does an error raised with a database error's text in it: of those only the type and the
stack are logged.
"""

import re
import textwrap
import traceback

# Drivers whose messages can quote a value even where they carry no SQLSTATE.
_DRIVERS = ("asyncpg", "psycopg", "sqlalchemy.dialects")
# As repr writes them. Above 10ffff there is no character.
_ESCAPE = re.compile(
    r"\\(?:(?P<code>x[0-9a-f]{2}|u[0-9a-f]{4}|U00(?:0[0-9a-f]|10)[0-9a-f]{4})|(?P<char>.))",
    re.DOTALL,
)
# From this length, a repeated line counts wherever it is; a shorter one only as whole words.
_LONG = 8
_CAUSE = "The above exception was the direct cause of the following exception:"
_CONTEXT = "During handling of the above exception, another exception occurred:"


def is_database_error(error: BaseException) -> bool:
    """A driver's error, or SQLAlchemy's around one (told by its attributes: this package does not
    depend on either)."""
    return (
        hasattr(error, "sqlstate")
        or (hasattr(error, "orig") and hasattr(error, "statement"))
        or any(
            kind.__module__.startswith(_DRIVERS)
            # A session used again after a failed flush: quotes that error, and links to nothing.
            or (kind.__module__, kind.__name__) == ("sqlalchemy.exc", "PendingRollbackError")
            for kind in type(error).__mro__
        )
    )


def describe_database_error(error: BaseException) -> str:
    """One line: the type, and which SQLSTATE, table, column and constraint, as far as known."""
    source = getattr(error, "orig", None) or error  # SQLAlchemy's error around the driver's
    diagnostics = getattr(source, "diag", None)  # where psycopg keeps the names
    facts = {
        "sqlstate": getattr(source, "sqlstate", None),
        **{
            name: getattr(source, f"{name}_name", None)
            or getattr(diagnostics, f"{name}_name", None)
            for name in ("table", "column", "constraint")
        },
    }
    known = ", ".join(f"{name}={value}" for name, value in facts.items() if value)
    kind = type(error)
    return f"{kind.__module__}.{kind.__qualname__}: [{known or 'no details'}] message withheld"


def _linked(error: BaseException) -> list[BaseException]:
    """What it came from, shown in the traceback or not (`raise ... from None`), and its members."""
    members = error.exceptions if isinstance(error, BaseExceptionGroup) else ()
    links = (error.__cause__, error.__context__, *members)
    return [linked for linked in links if linked is not None]


def _reachable(errors: list[BaseException]) -> dict[int, BaseException]:
    found: dict[int, BaseException] = {}
    todo = list(errors)
    while todo:
        error = todo.pop()
        if id(error) not in found:
            found[id(error)] = error
            todo += _linked(error)
    return found


def _name(error: BaseException) -> str:
    kind = type(error)
    module = "" if kind.__module__ == "builtins" else f"{kind.__module__}."
    return f"{module}{kind.__qualname__}"


def _without_statement(text: str) -> str:
    """SQLAlchemy adds the statement to its message. It holds placeholders, not values, and its
    lines (")", "vendors") would match in any message."""
    before, _, rest = text.partition("\n[SQL: ")
    end = re.search(r"\]$", rest, re.MULTILINE)
    return before + rest[end.end() :] if end else text


def _message(error: BaseException) -> str:
    """What Python prints after the type: the message and the notes."""
    return "".join(traceback.format_exception_only(error)).removeprefix(f"{_name(error)}: ")


def _lines(error: BaseException) -> set[str]:
    """Of the message and the notes, and of the texts they were made from: a group's message is
    printed with the number of members, a KeyError's key as its repr."""
    group = [error.message] if isinstance(error, BaseExceptionGroup) else []
    texts = [_message(error), *group, *(arg for arg in error.args if isinstance(arg, str))]
    lines = {line.strip() for text in texts for line in _without_statement(text).splitlines()}
    return {line for line in lines if re.search(r"\w", line)}


def _unescaped(escape: re.Match[str]) -> str:
    code, char = escape["code"], escape["char"]
    if code:
        return chr(int(code[1:], 16))
    return {"n": "\n", "r": "\r", "t": "\t"}.get(char, char)


def _readings(text: str) -> list[str]:
    """The text, and what it says once each repr in it is undone, down to a repr of a repr of a
    repr (not to the end: a crafted value could make that take minutes)."""
    readings = [text]
    for _ in range(3):
        readings.append(_ESCAPE.sub(_unescaped, readings[-1]))
    return readings


def _repeats(text: str, quoted: set[str]) -> bool:
    return any(
        line in reading
        # "0" or "id" turns up inside other words and numbers.
        and (len(line) >= _LONG or re.search(rf"(?<!\w){re.escape(line)}(?!\w)", reading))
        for reading in _readings(text)
        for line in quoted
    )


def _withheld(error: BaseException) -> set[int]:
    """The ids of the errors whose message may quote a value: the database errors, all they came
    from, and any other that repeats a line of one of those in its message or notes."""
    every = _reachable([error])
    quoting = _reachable([found for found in every.values() if is_database_error(found)])
    quoted = {line for found in quoting.values() for line in _lines(found)}
    withheld = set(quoting)
    for key, found in every.items():
        if _repeats(_message(found), quoted):
            withheld.add(key)
    return withheld


def _describe(error: BaseException, withheld: set[int]) -> str:
    if is_database_error(error):
        return f"{describe_database_error(error)}\n"
    if id(error) not in withheld:
        return "".join(traceback.format_exception_only(error))
    return f"{_name(error)}: message withheld\n"


def _format_one(error: BaseException, seen: set[int], withheld: set[int]) -> str:
    stack = "".join(traceback.format_tb(error.__traceback__))
    text = f"Traceback (most recent call last):\n{stack}" if stack else ""
    text += _describe(error, withheld)
    if isinstance(error, BaseExceptionGroup):
        for number, member in enumerate(error.exceptions, 1):
            text += f"  ---- {number} ----\n"
            text += textwrap.indent(_format_chain(member, seen, withheld), "  ")
    return text


def _format_chain(error: BaseException, seen: set[int], withheld: set[int]) -> str:
    parts: list[str] = []
    current: BaseException | None = error
    while current is not None and id(current) not in seen:
        seen.add(id(current))
        parts.append(_format_one(current, seen, withheld))
        if current.__cause__ is not None:
            link, current = _CAUSE, current.__cause__
        elif current.__context__ is not None and not current.__suppress_context__:
            link, current = _CONTEXT, current.__context__
        else:
            break
        if id(current) not in seen:
            parts.append(f"\n{link}\n\n")
    return "".join(reversed(parts))


def format_exception(error: BaseException) -> str:
    """The error with its stack, causes and group members, as Python prints them, but without the
    message of a database error, of what it came from and of what repeats it. The exceptions
    themselves are not changed."""
    return _format_chain(error, set(), _withheld(error)).rstrip("\n")
