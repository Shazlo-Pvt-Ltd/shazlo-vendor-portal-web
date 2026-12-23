"""Request signing: the contract's worked example, and every way a request can fail."""

import re
from pathlib import Path

import pytest

from shazlo_security.signing import (
    SIGNATURE_HEADER,
    BadSignatureError,
    MalformedSignatureError,
    RequestSigner,
    RequestVerifier,
    SignatureError,
    SigningKey,
    StaleTimestampError,
    UnknownKeyError,
    canonical_target,
    check_key_id,
    sign_v1,
    sign_v2,
)

CONTRACT_OPENAPI = (
    Path(__file__).resolve().parents[3] / "docs" / "adr" / "0003-contract" / "openapi.yaml"
)

# The worked example in docs/adr/0003-contract/README.md.
SECRET = b"shazlo-contract-test-secret-not-for-production"
TIMESTAMP = 1792750800
BODY = (
    b'{"event_id":"d2c8a7b1-3e5f-4092-8b4c-6f9e1d8b2c35","type":"brand_profile.unpublished",'
    b'"version":4,"occurred_at":"2026-10-24T08:00:00Z","producer":"vendor-api","aggregate":'
    b'{"type":"brand_profile","id":"3f0c8a52-6b0e-4a8b-9c1d-2a7d5e9b1c10"},"payload":'
    b'{"vendor_id":"3f0c8a52-6b0e-4a8b-9c1d-2a7d5e9b1c10","reason":"vendor_suspended",'
    b'"unpublished_at":"2026-10-24T08:00:00Z"}}'
)
V1_SIGNATURE = "v1=634f5e1066ac490d1e347ddf886c874a5083ec5f01b38c706c069e3056470785"
METHOD = "POST"
TARGET = b"/internal/v1/events"
SIGNATURE = sign_v2(SECRET, TIMESTAMP, METHOD, TARGET, BODY)
VERSIONS = b"/internal/v1/versions?aggregate_type=product&limit=500"

K1 = SigningKey("k1", SECRET)
K2 = SigningKey("k2", b"a-second-secret-for-a-rotation-0123456789")


def clock_at(seconds: float):  # type: ignore[no-untyped-def]
    return lambda: seconds


def signed(
    key: SigningKey = K1,
    body: bytes = BODY,
    at: int = TIMESTAMP,
    method: str = METHOD,
    target: bytes = TARGET,
) -> dict[str, str]:
    return RequestSigner(key, clock_at(at)).headers(method, target, body)


def v1_signed(body: bytes = BODY) -> dict[str, str]:
    return {
        "X-Shazlo-Key-Id": "k1",
        "X-Shazlo-Timestamp": str(TIMESTAMP),
        "X-Shazlo-Signature": sign_v1(SECRET, TIMESTAMP, body),
    }


def check(
    v: RequestVerifier,
    headers: dict[str, str],
    body: bytes = BODY,
    method: str = METHOD,
    target: bytes = TARGET,
) -> SigningKey:
    return v.verify(headers, body, method=method, target=target)


def verifier(*keys: SigningKey, now: float = TIMESTAMP) -> RequestVerifier:
    return RequestVerifier(keys or (K1,), clock_at(now))


def test_the_contract_test_vector() -> None:
    assert len(BODY) == 371
    assert sign_v1(SECRET, TIMESTAMP, BODY) == V1_SIGNATURE


def test_the_signer_sends_the_three_headers() -> None:
    assert signed() == {
        "X-Shazlo-Key-Id": "k1",
        "X-Shazlo-Timestamp": str(TIMESTAMP),
        "X-Shazlo-Signature": SIGNATURE,
    }


def test_a_signed_request_verifies_and_names_its_key() -> None:
    assert check(verifier(), signed(), BODY) is K1


def test_header_names_are_case_insensitive() -> None:
    headers = {name.lower(): value for name, value in signed().items()}
    assert check(verifier(), headers, BODY) is K1


def test_a_changed_body_is_refused() -> None:
    with pytest.raises(BadSignatureError):
        check(verifier(), signed(), BODY.replace(b'"version":4', b'"version":5'))


def test_a_reserialised_body_is_refused() -> None:
    # The same JSON with a space added is different bytes, so a different signature.
    with pytest.raises(BadSignatureError):
        check(verifier(), signed(), BODY.replace(b'","', b'", "', 1))


def test_a_changed_timestamp_is_refused() -> None:
    headers = signed() | {"X-Shazlo-Timestamp": str(TIMESTAMP + 1)}
    with pytest.raises(BadSignatureError):
        check(verifier(), headers, BODY)


def test_a_signature_from_another_secret_is_refused() -> None:
    other = SigningKey("k1", b"x" * 40)
    with pytest.raises(BadSignatureError):
        check(verifier(), signed(other), BODY)


def test_an_unknown_key_id_is_refused() -> None:
    with pytest.raises(UnknownKeyError):
        check(verifier(), signed(K2), BODY)


@pytest.mark.parametrize("offset", [60, -60, 0])
def test_the_window_includes_sixty_seconds(offset: int) -> None:
    assert check(verifier(now=TIMESTAMP + offset), signed(), BODY) is K1


@pytest.mark.parametrize("offset", [61, -61, 3600])
def test_outside_the_window_is_refused(offset: int) -> None:
    with pytest.raises(StaleTimestampError):
        check(verifier(now=TIMESTAMP + offset), signed(), BODY)


@pytest.mark.parametrize("missing", ["X-Shazlo-Key-Id", "X-Shazlo-Timestamp", SIGNATURE_HEADER])
def test_a_missing_header_is_refused(missing: str) -> None:
    headers = {name: value for name, value in signed().items() if name != missing}
    with pytest.raises(MalformedSignatureError):
        check(verifier(), headers, BODY)


@pytest.mark.parametrize("timestamp", ["", "abc", "-5", "1.5", "01792750800", " 1792750800", "1e9"])
def test_a_malformed_timestamp_is_refused(timestamp: str) -> None:
    with pytest.raises(MalformedSignatureError):
        check(verifier(), signed() | {"X-Shazlo-Timestamp": timestamp}, BODY)


@pytest.mark.parametrize(
    "signature",
    [
        "",
        SIGNATURE.removeprefix("v2="),
        SIGNATURE.replace("v2=", "v3="),
        SIGNATURE.upper(),
        SIGNATURE[:-1],
        SIGNATURE + "0",
    ],
)
def test_a_malformed_signature_is_refused(signature: str) -> None:
    with pytest.raises(MalformedSignatureError):
        check(verifier(), signed() | {SIGNATURE_HEADER: signature}, BODY)


def test_two_keys_are_both_accepted_during_a_rotation() -> None:
    both = verifier(K1, K2)
    assert check(both, signed(K1)) is K1
    assert check(both, signed(K2)) is K2


def test_a_retired_key_stops_working() -> None:
    with pytest.raises(UnknownKeyError):
        check(verifier(K2), signed(K1), BODY)


def test_every_failure_is_a_signature_error_with_a_code() -> None:
    codes = {
        cls.code
        for cls in (
            MalformedSignatureError,
            UnknownKeyError,
            StaleTimestampError,
            BadSignatureError,
        )
    }
    assert len(codes) == 4
    assert all(issubclass(c, SignatureError) for c in (BadSignatureError, UnknownKeyError))


def test_a_weak_secret_is_refused() -> None:
    with pytest.raises(ValueError, match="at least 32 bytes"):
        SigningKey("k1", b"short")


@pytest.mark.parametrize(
    "key_id", ["", " k1", "k 1", "-k1", "k" * 33, "k" * 65, "k1\n", "k.1", "k1:x"]
)
def test_a_bad_key_id_is_refused(key_id: str) -> None:
    with pytest.raises(ValueError, match="key id"):
        SigningKey(key_id, SECRET)


def contract_key_id() -> re.Pattern[str]:
    """The `X-Shazlo-Key-Id` pattern from the contract's openapi.yaml (read as text: this
    package does not depend on a YAML parser)."""
    text = CONTRACT_OPENAPI.read_text(encoding="utf-8")
    block = text.split("\n    KeyId:\n", 1)[1].split("\n    Timestamp:\n", 1)[0]
    found = re.search(r"^ +pattern: '\^(.+)\$'$", block, re.MULTILINE)
    assert found, "no anchored pattern under components.parameters.KeyId"
    # JSON Schema's `$` is the end of the string; Python's also matches before a final newline,
    # so the anchors are dropped and the pattern is used with `fullmatch`.
    return re.compile(found.group(1))


def accepted(key_id: str) -> bool:
    try:
        check_key_id(key_id)
    except ValueError:
        return False
    return True


KEY_ID_EXAMPLES = [
    "k1",
    "k2",
    "e2e",
    "key-1",
    "KEY_2026_01",
    "0",
    "k" * 32,
    "k" * 33,
    "k" * 64,
    "k.1",
    "2026.12.09",
    "-k1",
    "_k1",
    "",
    " k1",
    "k1 ",
    "k 1",
    "k1\n",
    "k1:x",
    "ключ",
]


@pytest.mark.parametrize("key_id", KEY_ID_EXAMPLES)
def test_every_key_id_the_code_accepts_is_one_the_contract_accepts(key_id: str) -> None:
    """A receiver that checks the contract's pattern refuses the header, so an id accepted here
    but not there would have every event dead-lettered instead of failing at startup."""
    if accepted(key_id):
        assert contract_key_id().fullmatch(key_id)


@pytest.mark.parametrize("key_id", KEY_ID_EXAMPLES)
def test_the_code_and_the_contract_agree_on_key_ids(key_id: str) -> None:
    # The one difference on purpose: the code also wants a letter or digit first (so `-k1`
    # never reads as an option), which can only refuse an id at startup, never on the wire.
    starts_well = key_id[:1].isascii() and key_id[:1].isalnum()
    contract = bool(contract_key_id().fullmatch(key_id))
    assert accepted(key_id) == (contract and starts_well)


def test_a_key_id_configured_twice_is_refused() -> None:
    with pytest.raises(ValueError, match="configured twice"):
        RequestVerifier([K1, SigningKey("k1", b"y" * 40)])


def test_a_verifier_needs_a_key() -> None:
    with pytest.raises(ValueError, match="at least one key"):
        RequestVerifier([])


def test_the_secret_is_never_printed() -> None:
    assert SECRET.decode() not in repr(K1)
    assert SECRET.decode() not in str(K1)
    assert "k1" in repr(K1)


# --- v2: the method, path and query are signed -------------------------------------------------


@pytest.mark.parametrize(
    ("method", "target"),
    [
        ("GET", b"/internal/v1/versions?aggregate_type=vendor&limit=500"),
        ("GET", VERSIONS + b"&cursor=x"),
        ("GET", b"/internal/v1/versions?aggregate_type=product"),
        ("GET", b"/internal/v1/versions"),
        ("GET", b"/internal/v1/events?aggregate_type=product&limit=500"),
        ("POST", VERSIONS),
        # An encoding the signer did not use is a different request.
        ("GET", b"/internal/v1/versions?aggregate_type=%70roduct&limit=500"),
        ("GET", b"/internal/v1/%76ersions?aggregate_type=product&limit=500"),
    ],
)
def test_a_replay_on_another_request_is_refused(method: str, target: bytes) -> None:
    headers = signed(method="GET", target=VERSIONS, body=b"")
    assert check(verifier(), headers, b"", "GET", VERSIONS) is K1
    with pytest.raises(BadSignatureError):
        check(verifier(), headers, b"", method, target)


def test_the_order_of_different_parameters_does_not_matter() -> None:
    headers = signed(method="GET", target=b"/v?b=2&a=1", body=b"")
    assert check(verifier(), headers, b"", "GET", b"/v?a=1&b=2") is K1


def test_the_order_of_a_repeated_parameter_matters() -> None:
    headers = signed(method="GET", target=b"/v?a=1&a=2", body=b"")
    with pytest.raises(BadSignatureError):
        check(verifier(), headers, b"", "GET", b"/v?a=2&a=1")


@pytest.mark.parametrize(
    ("target", "canonical"),
    [
        (b"/v", b"/v"),
        (b"/v?", b"/v"),
        (b"/v?b&a=", b"/v?a=&b"),
        (b"/v?a-=1&a=2", b"/v?a=2&a-=1"),
        (b"/v?q=%2F+%20;x=1", b"/v?q=%2F+%20;x=1"),
    ],
)
def test_the_canonical_target(target: bytes, canonical: bytes) -> None:
    assert canonical_target(target) == canonical


def test_bytes_cannot_move_from_the_query_to_the_body() -> None:
    headers = signed(method="GET", target=b"/v?cursor=abc.def", body=b"")
    with pytest.raises(BadSignatureError):
        check(verifier(), headers, b"def", "GET", b"/v?cursor=abc.")


@pytest.mark.parametrize("target", [b"/v\n", b"/v?a=1\n"])
def test_a_newline_in_the_target_cannot_be_signed_or_verified(target: bytes) -> None:
    with pytest.raises(ValueError, match="newline"):
        signed(target=target)
    with pytest.raises(MalformedSignatureError):
        check(verifier(), signed(), target=target)


def test_a_v2_signature_cannot_be_replayed_as_v1() -> None:
    """With the whole v2 signing string sent as the body, a v1 check must still not match."""
    headers = signed(method="GET", target=VERSIONS, body=b"")
    mac = headers[SIGNATURE_HEADER].removeprefix("v2=")
    downgraded = headers | {SIGNATURE_HEADER: f"v1={mac}"}
    message = b"\n".join([b"v2", str(TIMESTAMP).encode(), b"GET", VERSIONS, b""])
    for body in (b"", message, message.partition(b"\n")[2]):
        with pytest.raises(BadSignatureError):
            check(verifier(), downgraded, body, "GET", VERSIONS)


def test_v1_is_still_accepted_during_the_migration() -> None:
    # ... on any method and path, which is what is left open until it is turned off.
    assert check(verifier(), v1_signed()) is K1
    assert check(verifier(), v1_signed(), method="GET", target=VERSIONS) is K1


def test_v1_is_refused_once_turned_off() -> None:
    strict = RequestVerifier([K1], clock_at(TIMESTAMP), accept_v1=False)
    with pytest.raises(MalformedSignatureError):
        check(strict, v1_signed())
    assert check(strict, signed()) is K1
