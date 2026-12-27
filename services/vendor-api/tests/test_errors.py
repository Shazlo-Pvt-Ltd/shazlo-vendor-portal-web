"""Errors raised from many places are kinds, never one shared exception instance.

CPython adds the frames of every `raise` to an instance's `__traceback__`. Starlette clears it
after its handler answers, but an error caught and answered anywhere else (the refresh endpoint,
the reconciliation job) kept growing, and kept every request's frames and locals alive.
"""

import importlib
import pkgutil
from types import TracebackType

import pytest

import vendor_api
from vendor_api.core.errors import ApiError

SKIPPED = {"vendor_api.main", "vendor_api.admin_main", "vendor_api.events_main"}


def depth(traceback: TracebackType | None) -> int:
    frames = 0
    while traceback is not None:
        frames, traceback = frames + 1, traceback.tb_next
    return frames


def test_no_module_keeps_an_error_instance_to_raise_again() -> None:
    shared = []
    for module_info in pkgutil.walk_packages(vendor_api.__path__, "vendor_api."):
        # Alembic's scripts run only under Alembic; the uvicorn entry points build an app from
        # the environment when imported.
        if ".migrations" in module_info.name or module_info.name in SKIPPED:
            continue
        module = importlib.import_module(module_info.name)
        shared += [
            f"{module_info.name}.{name}"
            for name, value in vars(module).items()
            if isinstance(value, ApiError)
        ]
    assert shared == []


def raised(kind: type[ApiError], times: int) -> list[ApiError]:
    caught: list[ApiError] = []
    for _ in range(times):
        with pytest.raises(ApiError) as error:
            raise kind
        caught.append(error.value)
    return caught


def test_a_kind_is_a_new_error_on_every_raise() -> None:
    not_found = ApiError.kind(404, "thing_not_found", "Thing not found")
    caught = raised(not_found, 3)
    assert len({id(error) for error in caught}) == 3
    assert [depth(error.__traceback__) for error in caught] == [1, 1, 1]
    first = caught[0]
    assert isinstance(first, not_found)
    assert (first.status_code, first.code, first.message) == (
        404,
        "thing_not_found",
        "Thing not found",
    )
    assert str(first) == "Thing not found"
    # What the code compares with (`error.code != REFRESH_CONFLICT.code`) is on the kind too.
    assert (not_found.status_code, not_found.code) == (404, "thing_not_found")


def test_a_kind_gives_each_error_its_own_headers() -> None:
    unauthorized = ApiError.kind(401, "unauthorized", "No", headers={"WWW-Authenticate": "Bearer"})
    one, two = raised(unauthorized, 2)
    assert one.headers == {"WWW-Authenticate": "Bearer"}
    assert one.headers is not two.headers
