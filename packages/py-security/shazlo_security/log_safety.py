"""Exceptions as text for the logs, without the data a database error quotes.

Postgres describes a failed statement with the values in it: the whole row of a failed check, the
key that already exists, the text that is no number. The drivers put that in the exception's
message, and SQLAlchemy repeats it (`hide_parameters` leaves out only its own copy). So a database
error is logged as its type, SQLSTATE, table, column and constraint, with its stack, and never by
its message.
"""

import textwrap
import traceback

# Drivers whose messages can quote a value even where they carry no SQLSTATE.
_DRIVERS = ("asyncpg", "psycopg", "sqlalchemy.dialects")
_CAUSE = "The above exception was the direct cause of the following exception:"
_CONTEXT = "During handling of the above exception, another exception occurred:"


def is_database_error(error: BaseException) -> bool:
    """A driver's error, or SQLAlchemy's around one (told by its attributes: this package does not
    depend on either)."""
    return (
        hasattr(error, "sqlstate")
        or (hasattr(error, "orig") and hasattr(error, "statement"))
        or any(kind.__module__.startswith(_DRIVERS) for kind in type(error).__mro__)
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


def _format_one(error: BaseException, seen: set[int]) -> str:
    stack = "".join(traceback.format_tb(error.__traceback__))
    text = f"Traceback (most recent call last):\n{stack}" if stack else ""
    if is_database_error(error):
        return f"{text}{describe_database_error(error)}\n"
    text += "".join(traceback.format_exception_only(error))
    if isinstance(error, BaseExceptionGroup):
        for number, member in enumerate(error.exceptions, 1):
            text += f"  ---- {number} ----\n" + textwrap.indent(_format_chain(member, seen), "  ")
    return text


def _format_chain(error: BaseException, seen: set[int]) -> str:
    parts: list[str] = []
    current: BaseException | None = error
    while current is not None and id(current) not in seen:
        seen.add(id(current))
        parts.append(_format_one(current, seen))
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
    """The error with its stack, causes and group members, as Python prints them, but for database
    errors, whose message is left out. The exceptions themselves are not changed."""
    return _format_chain(error, set()).rstrip("\n")
