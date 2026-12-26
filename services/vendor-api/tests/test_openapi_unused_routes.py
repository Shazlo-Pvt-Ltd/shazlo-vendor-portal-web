"""Admin routes that no screen calls say in the OpenAPI document who they are for (#476)."""

import json

import pytest

from vendor_api.openapi import build_openapi


@pytest.mark.parametrize(
    "path",
    [
        "/v1/admin/me",
        "/v1/admin/reviews",
        "/v1/admin/vendors/{vendor_id}/commission",
        "/v1/admin/outbox/stats",
    ],
)
def test_route_says_who_it_is_for(path: str) -> None:
    operation = json.loads(build_openapi("admin"))["paths"][path]["get"]
    description = " ".join(operation["description"].split())
    assert "No screen calls this" in description
    assert "it is for" in description
