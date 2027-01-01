"""Who may call `/internal/v1/*` (docs/05-api-design.md section 8.1).

Core signs as ADR 0003 section 2 says (`shazlo_security.signing`): `v2=` over the timestamp, method,
path, query and raw body, under the secret of the Core to vendor direction. It is checked over the
bytes as received, before they are parsed, and compared in constant time. `v1=`, which leaves the
method and path unsigned, is not accepted.
"""

import time
from collections.abc import Callable, Mapping

from shazlo_security.signing import RequestVerifier, SignatureError, SigningKey

SENDER = "core"


def verifier(key_id: str, secret: bytes, clock: Callable[[], float] = time.time) -> RequestVerifier:
    """Accepts `v2=` only, signed at most 60 seconds from `clock`."""
    return RequestVerifier([SigningKey(key_id, secret)], clock, accept_v1=False)


def refusal(
    checked: RequestVerifier,
    headers: Mapping[str, str],
    body: bytes,
    *,
    method: str,
    target: bytes,
) -> str | None:
    """Why the request is refused, as a fixed word for the log, or None when Core signed it.
    `target` is the path and query as received, still percent-encoded. `headers` must look names
    up case-insensitively (Starlette's do)."""
    if headers.get("X-Service") != SENDER:
        return "sender"
    try:
        checked.verify(headers, body, method=method, target=target)
    except SignatureError as error:
        return error.code
    return None
