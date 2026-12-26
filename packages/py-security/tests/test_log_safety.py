"""Database errors in the logs: which one it was, never the values it quotes."""

from collections.abc import Callable
from types import SimpleNamespace

import pytest

from shazlo_security.log_safety import describe_database_error, format_exception

VALUE = "asha@example.test"


class PostgresLikeError(Exception):
    """What asyncpg raises: the names as attributes, the row in the message."""

    sqlstate = "23505"
    table_name = "admins"
    constraint_name = "uq_admins_email"


class WrappedError(Exception):
    """What SQLAlchemy raises around it."""

    statement = "INSERT INTO admins ..."

    def __init__(self, orig: Exception) -> None:
        super().__init__(f"{orig} [SQL: ...]")
        self.orig = orig


def driver_error() -> PostgresLikeError:
    return PostgresLikeError(f"duplicate key\nDETAIL:  Key (email)=({VALUE})\nx already exists.")


def raised(make: Callable[[], None]) -> Exception:
    with pytest.raises(Exception) as caught:  # noqa: PT011
        make()
    return caught.value


def cause() -> None:
    try:
        raise driver_error()
    except PostgresLikeError as error:
        raise WrappedError(error) from error


def context() -> None:
    try:
        cause()
    except WrappedError:
        raise RuntimeError("while cleaning up")  # noqa: B904


def group() -> None:
    raise ExceptionGroup("two", [ValueError("the other"), raised(context)])


@pytest.mark.parametrize("make", [cause, context, group])
def test_the_values_are_left_out_wherever_the_error_is(make: Callable[[], None]) -> None:
    error = raised(make)
    text = format_exception(error)
    assert VALUE not in text
    assert "DETAIL" not in text
    # What is needed to find the problem stays: which rule, and where.
    assert "sqlstate=23505, table=admins, constraint=uq_admins_email" in text
    assert 'test_log_safety.py", line' in text
    assert "in cause" in text


def test_the_error_itself_is_not_changed() -> None:
    error = raised(cause)
    format_exception(error)
    assert isinstance(error, WrappedError)
    assert VALUE in str(error)
    assert VALUE in str(error.orig)


def test_other_errors_read_as_python_prints_them() -> None:
    text = format_exception(raised(group))
    assert "ValueError: the other" in text
    assert "RuntimeError: while cleaning up" in text
    assert text.index("PostgresLikeError") < text.index("WrappedError") < text.index("RuntimeError")
    assert "direct cause" in text
    assert "another exception occurred" in text


def test_an_error_that_is_its_own_context_ends() -> None:
    first, second = ValueError("first"), ValueError("second")
    first.__context__, second.__context__ = second, first
    assert format_exception(first).count("ValueError: first") == 1


def test_one_line_names_the_error_with_psycopgs_names_too() -> None:
    class PsycopgLikeError(Exception):
        sqlstate = "23514"
        diag = SimpleNamespace(table_name="vendors", constraint_name="ck_phone", column_name=None)

    line = describe_database_error(PsycopgLikeError(VALUE))
    assert line.endswith(
        "PsycopgLikeError: [sqlstate=23514, table=vendors, constraint=ck_phone] message withheld"
    )
    assert "sqlstate=23514" in describe_database_error(WrappedError(PsycopgLikeError(VALUE)))


def from_the_codec() -> None:
    """A value the driver cannot encode: its codec's own error quotes it, and so does a note."""
    try:
        try:
            raise ValueError(f"invalid UUID '{VALUE}'")
        except ValueError as error:
            error.add_note(f"for {VALUE}")
            raise driver_error() from error
    except PostgresLikeError as error:
        raise WrappedError(error) from error


def from_a_group() -> None:
    members = [KeyError(VALUE), raised(from_the_codec)]
    raise driver_error() from ExceptionGroup(f"two for {VALUE}", members)


def shown_elsewhere_too() -> None:
    codec = ValueError(f"invalid UUID '{VALUE}'")
    failed = driver_error()
    failed.__cause__ = codec
    raise ExceptionGroup("two", [codec, failed])


@pytest.mark.parametrize("make", [from_the_codec, from_a_group, shown_elsewhere_too])
def test_what_a_database_error_came_from_is_withheld_too(make: Callable[[], None]) -> None:
    text = format_exception(raised(make))
    assert VALUE not in text
    assert "ValueError: message withheld" in text
    assert "sqlstate=23505" in text


def test_what_caused_a_database_error_keeps_its_stack() -> None:
    text = format_exception(raised(from_the_codec))
    assert "in from_the_codec" in text[: text.index("ValueError: message withheld")]


def repeats_it() -> None:
    try:
        cause()
    except WrappedError as error:
        raise RuntimeError(f"could not save: {error}") from error


def repeats_it_escaped() -> None:
    try:
        cause()
    except WrappedError as error:
        raise RuntimeError(f"could not save: {error.orig!r}") from error


def repeats_it_and_hides_the_cause() -> None:
    try:
        cause()
    except WrappedError as error:
        raise RuntimeError(str(error)) from None


def repeats_it_in_a_note() -> None:
    try:
        cause()
    except WrappedError as error:
        failed = RuntimeError("could not save")
        failed.add_note(str(error))
        raise failed from error


def repeats_it_as_a_group() -> None:
    error = raised(cause)
    raise ExceptionGroup(f"failed: {error}", [error])


@pytest.mark.parametrize(
    "make",
    [
        repeats_it,
        repeats_it_escaped,
        repeats_it_and_hides_the_cause,
        repeats_it_in_a_note,
        repeats_it_as_a_group,
    ],
)
def test_an_error_that_repeats_a_database_errors_message_is_withheld(
    make: Callable[[], None],
) -> None:
    text = format_exception(raised(make))
    assert VALUE not in text
    assert "DETAIL" not in text
    assert f"in {make.__name__}" in text
    assert "message withheld" in text


@pytest.mark.parametrize("character", ["\t", "\xa0", "\u200b", "\U000e0001", "\\", "'\"", "\\n"])
@pytest.mark.parametrize("write", [repr, ascii, lambda error: repr(repr(error))])
def test_a_repr_that_escapes_the_value_is_recognised(
    character: str, write: Callable[[Exception], str]
) -> None:
    failed = PostgresLikeError(f"invalid input: {VALUE}{character}.")
    error = RuntimeError(f"could not save: {write(failed)}")
    error.__cause__ = failed
    assert VALUE not in format_exception(error)


def test_a_short_message_below_does_not_withhold_unrelated_ones() -> None:
    failed = driver_error()
    failed.__cause__ = ExceptionGroup("two", [KeyError(0), ValueError("Error")])
    others = [ConnectionResetError(104, "reset by peer"), RuntimeError("central answered 500")]
    text = format_exception(ExceptionGroup("three", [failed, *others]))
    assert "ConnectionResetError: [Errno 104] reset by peer" in text
    assert "RuntimeError: central answered 500" in text


@pytest.mark.parametrize("message", ["no vendor Asha", "could not save: ValueError('Asha')"])
def test_a_short_message_repeated_as_a_word_is_withheld(message: str) -> None:
    failed = driver_error()
    failed.__cause__ = ValueError("Asha")
    error = RuntimeError(message)
    error.__cause__ = failed
    assert "Asha" not in format_exception(error)


def test_a_line_of_the_statement_does_not_withhold_unrelated_messages() -> None:
    statement = "[SQL: SELECT x[1] FROM (\nvendors\n)\n]"
    failed = PostgresLikeError(f"no number: {VALUE}\n{statement}\nmore about it")
    error = RuntimeError("could not save vendors (id 5)")
    error.__cause__ = failed
    assert "RuntimeError: could not save vendors (id 5)" in format_exception(error)
    error.add_note("more about it")  # what follows the statement still counts
    assert "RuntimeError: message withheld" in format_exception(error)


def with_a_note() -> tuple[Exception, str]:
    error = ValueError("bad")
    error.add_note(f"for {VALUE}")
    return error, f"for {VALUE}"


def with_a_key() -> tuple[Exception, str]:
    return KeyError(f"{VALUE}\t"), f"{VALUE}\t"


def with_members() -> tuple[Exception, str]:
    return ExceptionGroup(f"two for {VALUE}", [ValueError("bad")]), f"two for {VALUE}"


@pytest.mark.parametrize("make", [with_a_note, with_a_key, with_members])
def test_a_note_a_key_or_a_groups_message_repeated_is_withheld(
    make: Callable[[], tuple[Exception, str]],
) -> None:
    below, repeated = make()
    failed = driver_error()
    failed.__cause__ = below
    error = RuntimeError(f"no {repeated}")
    error.__cause__ = failed
    assert VALUE not in format_exception(error)


def test_an_error_whose_text_cannot_be_made_is_still_logged() -> None:
    class BrokenError(Exception):
        def __str__(self) -> str:
            raise TypeError

    failed = driver_error()
    failed.__cause__ = BrokenError()
    assert "BrokenError: message withheld" in format_exception(failed)
