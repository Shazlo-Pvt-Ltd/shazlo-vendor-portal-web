"""HMAC signing of server-to-server requests (ADR 0003, section 2).

The producer signs the **exact bytes** it sends; the receiver verifies the exact bytes it
received, before it parses them, together with the method, path and query. Three headers carry the
proof:

- `X-Shazlo-Key-Id`: which shared secret signed the request (two may be active during a rotation);
- `X-Shazlo-Timestamp`: Unix seconds when it was signed;
- `X-Shazlo-Signature`: `v2=` and the lowercase hex of `HMAC_SHA256(secret, signing string)`.

The v2 signing string is `"v2\n" timestamp "\n" METHOD "\n" path[?sorted-query] "\n" body`. The
newlines cannot occur in a method, path or query, so the fields cannot run into each other, and no
v1 signing string (which starts with a digit) is ever a v2 one.

**v1** (`timestamp.body`, which leaves the method, path and query unsigned) is what the contract
had before. A verifier still accepts it while producers migrate, unless `accept_v1` is off.

A receiver refuses a timestamp more than 60 seconds from its own clock, so a captured request is
useless after about a minute (inside it, a replay is harmless: the receiver de-duplicates on the
event id; any other request can be repeated unchanged). The signature is compared in constant time.

Nothing here knows about events or a service: it signs and verifies requests.
"""

import hashlib
import hmac
import re
import time
from collections.abc import Callable, Iterable, Mapping
from dataclasses import dataclass

KEY_ID_HEADER = "X-Shazlo-Key-Id"
TIMESTAMP_HEADER = "X-Shazlo-Timestamp"
SIGNATURE_HEADER = "X-Shazlo-Signature"
# A request signed more than this many seconds ago (or in the future) is refused.
DEFAULT_TOLERANCE_SECONDS = 60
# Secrets are generated with at least 32 random bytes and never committed (ADR 0003).
MIN_SECRET_BYTES = 32

# The contract's `^[A-Za-z0-9_-]{1,32}$` (docs/adr/0003-contract/openapi.yaml, `KeyId`): a
# receiver that checks it refuses anything else, and every event would be dead-lettered. Also
# starting with a letter or digit, which can only refuse an id at startup, never on the wire.
_KEY_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{0,31}")
# The timestamp as plain decimal digits with no leading zero, so there is one way to write it.
_TIMESTAMP = re.compile(r"0|[1-9][0-9]{0,11}")
_SIGNATURE = re.compile(r"v[12]=[0-9a-f]{64}")


class SignatureError(Exception):
    """A request could not be verified. `code` is the machine-readable reason a receiver answers
    with (`401` for every one of them). The message never contains a secret or a signature."""

    code = "invalid_signature"


class MalformedSignatureError(SignatureError):
    code = "malformed_signature"


class UnknownKeyError(SignatureError):
    code = "unknown_key"


class StaleTimestampError(SignatureError):
    code = "stale_timestamp"


class BadSignatureError(SignatureError):
    code = "bad_signature"


def check_key_id(key_id: str) -> None:
    """Raises `ValueError` unless `key_id` can be sent as `X-Shazlo-Key-Id` (settings call it at
    startup, so a bad id fails there rather than on the first publish)."""
    if not _KEY_ID.fullmatch(key_id):
        raise ValueError(
            "a key id is 1 to 32 letters, digits, dashes or underscores, starting with a letter "
            "or digit"
        )


@dataclass(frozen=True)
class SigningKey:
    """A shared secret and the id it is known by (so two can be active during a rotation)."""

    key_id: str
    secret: bytes

    def __post_init__(self) -> None:
        check_key_id(self.key_id)
        if len(self.secret) < MIN_SECRET_BYTES:
            raise ValueError(f"a signing secret must be at least {MIN_SECRET_BYTES} bytes")

    def __repr__(self) -> str:
        # Never print the secret, in a log line or a traceback.
        return f"SigningKey(key_id={self.key_id!r}, secret=<hidden>)"


def _hex_hmac(secret: bytes, message: bytes) -> str:
    return hmac.new(secret, message, hashlib.sha256).hexdigest()


def sign_v1(secret: bytes, timestamp: int, body: bytes) -> str:
    """`v1=<hex>` over `"<timestamp>." + body`. Only for verifying older producers: it does not
    cover the method, path or query."""
    return "v1=" + _hex_hmac(secret, f"{timestamp}.".encode("ascii") + body)


def canonical_target(target: bytes) -> bytes:
    """`path?query` as it is signed: the query's `&`-separated parameters sorted by name.

    `target` is the path and query as on the request line. Nothing is decoded or re-encoded. The
    sort is stable, so repeated names keep their order (a receiver reads them in order). A target
    with no query, or an empty one, is the path alone.
    """
    path, _, query = target.partition(b"?")
    if not query:
        return path
    pieces = sorted(query.split(b"&"), key=lambda piece: piece.partition(b"=")[0])
    return path + b"?" + b"&".join(pieces)


def sign_v2(secret: bytes, timestamp: int, method: str, target: bytes, body: bytes) -> str:
    """`v2=<hex>` over the request (see the module doc). Pure: no clock, no key lookup."""
    fields = [method.upper().encode("ascii"), canonical_target(target)]
    if any(b"\n" in field for field in fields):
        raise ValueError("a method, path or query cannot contain a newline")
    message = b"\n".join([b"v2", str(timestamp).encode("ascii"), *fields, body])
    return "v2=" + _hex_hmac(secret, message)


class RequestSigner:
    """Signs requests with one key. `clock` returns Unix seconds (tests pass a fixed one)."""

    def __init__(self, key: SigningKey, clock: Callable[[], float] = time.time) -> None:
        self._key = key
        self._clock = clock

    @property
    def key_id(self) -> str:
        return self._key.key_id

    def headers(self, method: str, target: bytes, body: bytes) -> dict[str, str]:
        """The three headers for this request. `target` is the path and query exactly as sent
        (percent-encoded), and `body` the exact bytes sent."""
        timestamp = int(self._clock())
        return {
            KEY_ID_HEADER: self._key.key_id,
            TIMESTAMP_HEADER: str(timestamp),
            SIGNATURE_HEADER: sign_v2(self._key.secret, timestamp, method, target, body),
        }


class RequestVerifier:
    """Verifies a request against the keys it knows (more than one while a key is rotated)."""

    def __init__(
        self,
        keys: Iterable[SigningKey],
        clock: Callable[[], float] = time.time,
        tolerance_seconds: int = DEFAULT_TOLERANCE_SECONDS,
        *,
        accept_v1: bool = True,
    ) -> None:
        self._accept_v1 = accept_v1
        self._keys: dict[str, SigningKey] = {}
        for key in keys:
            # Two secrets under one id would silently drop one, and every request signed with it
            # would then fail as `bad_signature` in the middle of a rotation.
            if key.key_id in self._keys:
                raise ValueError(f"the key id {key.key_id!r} is configured twice")
            self._keys[key.key_id] = key
        if not self._keys:
            raise ValueError("a verifier needs at least one key")
        self._clock = clock
        self._tolerance = tolerance_seconds

    def verify(
        self, headers: Mapping[str, str], body: bytes, *, method: str, target: bytes
    ) -> SigningKey:
        """Returns the key that signed the request, or raises a `SignatureError`.

        `body` must be the raw bytes as received, never a re-serialised JSON document, and
        `target` the path and query as received, still percent-encoded. The order
        is the contract's: the key, then the timestamp window, then the signature, and nothing is
        parsed before all three pass.
        """
        lowered = {name.lower(): value for name, value in headers.items()}
        key_id = lowered.get(KEY_ID_HEADER.lower())
        timestamp = lowered.get(TIMESTAMP_HEADER.lower())
        signature = lowered.get(SIGNATURE_HEADER.lower())
        if key_id is None or timestamp is None or signature is None:
            raise MalformedSignatureError("a signature header is missing")
        key = self._keys.get(key_id)
        if key is None:
            raise UnknownKeyError("the key id is not known")
        if not _TIMESTAMP.fullmatch(timestamp):
            raise MalformedSignatureError("the timestamp is not a Unix time in seconds")
        if abs(self._clock() - int(timestamp)) > self._tolerance:
            raise StaleTimestampError("the timestamp is outside the allowed window")
        if not _SIGNATURE.fullmatch(signature):
            raise MalformedSignatureError(
                "the signature is not v1= or v2= and 64 lower-case hex digits"
            )
        if signature.startswith("v2="):
            try:
                expected = sign_v2(key.secret, int(timestamp), method, target, body)
            except ValueError as error:
                raise MalformedSignatureError("the method or path cannot be signed") from error
        elif self._accept_v1:
            expected = sign_v1(key.secret, int(timestamp), body)
        else:
            raise MalformedSignatureError("v1 signatures are no longer accepted")
        if not hmac.compare_digest(expected.encode("ascii"), signature.encode("ascii")):
            raise BadSignatureError("the signature does not match")
        return key
