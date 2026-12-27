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

`X-Service: core`, `X-Timestamp: <Unix seconds>` and
`X-Signature: <hex HMAC_SHA256(secret, timestamp + "." + raw body)>`, with the secret of the
Core to vendor direction. A timestamp more than 60 seconds off, or a bad signature, is `401`.

## Answers

| Answer | Meaning |
| --- | --- |
| `200 {"status": "accepted"}` | Stored |
| `200 {"status": "duplicate"}` | This `event_id` was stored before: nothing changed |
| `200 {"status": "stale"}` | The order already holds this `version` or a later one |
| `401 unauthenticated` | Signature, sender or timestamp refused |
| `422` (`validation_error`, `unknown_event_type`, `unknown_vendor`, `vendor_mismatch`) | Nothing stored; send it again once fixed |
| `413`, `5xx` | Nothing stored; `413` is a body over 1 MB (1,048,576 bytes) |
