# Internal contracts between Core and the vendor portal's backend

`docs/architecture.md` sections 5 and 10.2: the portal repository owns these files and Core pins a copy.

`events/` holds the events Core sends to `POST /internal/v1/events` (`docs/05-api-design.md` section 8):
one JSON Schema per type in `schemas/` and example events in `examples/`. vendor-api's
`tests/test_order_event_contract.py` validates the examples and runs them through the receiver.

**Core has not confirmed these yet.** Core has no event code at the time of writing, so the field
names inside `payload` are vendor-api's reading of the payload summaries in the design. Unknown
fields are allowed (events are add-only). Change a schema, its example and the receiver
(`vendor_api/services/order_events.py`) in one pull request.

## Signing

Core signs as [ADR 0003](../docs/adr/0003-contract/README.md#2-transport-and-signing) section 2
says, the form vendor-api already uses for what it sends: it covers the method and the path.

| Header | Value |
| --- | --- |
| `X-Service` | `core` (sent, not signed) |
| `X-Shazlo-Key-Id` | Which secret signed the request; the receiver knows one, `k1` unless set otherwise |
| `X-Shazlo-Timestamp` | Unix time in seconds when the request was signed |
| `X-Shazlo-Signature` | `v2=` and the lowercase hex of `HMAC_SHA256(secret, signing string)` |

The signing string is `"v2\n" timestamp "\nPOST\n" path "\n" body`, where `\n` is one newline
byte, `path` is the path as sent (`/internal/v1/events`, and `?` with the sorted query if there is
one) and `body` the exact bytes sent. The secret is that of the Core to vendor direction only.

A timestamp more than 60 seconds off, an unknown key id or a bad signature is `401`. Neither `v1=`
nor the earlier `X-Signature` over `timestamp.body` is accepted: they leave the path unsigned.
Inside the 60 seconds a request can only be repeated as it was, which answers `duplicate`.

### Test vector

Use this to test a sender. The secret is a test value, refused in production.

```
secret:         shazlo-contract-test-secret-not-for-production
key id:         k1
timestamp:      1792750800
body bytes:     209
signature:      v2=f69e7bbd07ff777a73ccf7c7c4c7a1244ac24fb0c978f9c496bf0a68e86e57fc
```

The body, with no newline at the end:

```
{"event_id":"eeeeeeee-0000-4000-8000-000000000010","type":"customer.deleted","version":1,"occurred_at":"2026-12-06T00:00:00Z","producer":"core","payload":{"customer_id":"3c0f7a52-6d8e-4b1a-9f2c-5a7e1d4b8c60"}}
```

The signing string is `"v2\n1792750800\nPOST\n/internal/v1/events\n"` followed by the body.

## Answers

| Answer | Meaning |
| --- | --- |
| `200 {"status": "accepted"}` | Stored |
| `200 {"status": "duplicate"}` | This `event_id` was stored before: nothing changed |
| `200 {"status": "stale"}` | The order already holds this `version` or a later one |
| `401 unauthenticated` | Signature, key id, sender or timestamp refused |
| `422` (`validation_error`, `unknown_event_type`, `unknown_vendor`, `vendor_mismatch`) | Nothing stored; send it again once fixed |
| `413`, `5xx` | Nothing stored; `413` is a body over 1 MB (1,048,576 bytes) |
