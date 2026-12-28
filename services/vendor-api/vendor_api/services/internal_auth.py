"""Who may call `/internal/v1/*` (docs/05-api-design.md section 8.1).

`X-Signature` is the hex HMAC-SHA256, under the secret of the Core to vendor direction, of
`X-Timestamp + "." + raw body`. It is checked over the bytes as received, before they are parsed,
and compared in constant time.
"""

import hashlib
import hmac
import re
from collections.abc import Mapping

SENDER = "core"
# A request signed more than this many seconds ago, or ahead of this clock, is refused.
TOLERANCE_SECONDS = 60
_TIMESTAMP = re.compile(r"[1-9][0-9]{0,11}")
_SIGNATURE = re.compile(r"[0-9a-f]{64}")


def refusal(headers: Mapping[str, str], body: bytes, secret: bytes, now: float) -> str | None:
    """Why the request is refused, as a fixed word for the log, or None when Core signed it.
    `headers` must look names up case-insensitively (Starlette's do)."""
    if headers.get("X-Service") != SENDER:
        return "sender"
    timestamp = headers.get("X-Timestamp", "")
    signature = headers.get("X-Signature", "")
    if not _TIMESTAMP.fullmatch(timestamp) or not _SIGNATURE.fullmatch(signature):
        return "malformed"
    if abs(now - int(timestamp)) > TOLERANCE_SECONDS:
        return "timestamp"
    expected = hmac.new(secret, timestamp.encode("ascii") + b"." + body, hashlib.sha256)
    if not hmac.compare_digest(expected.hexdigest(), signature):
        return "signature"
    return None
