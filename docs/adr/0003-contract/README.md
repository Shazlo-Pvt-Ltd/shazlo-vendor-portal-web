# Central-app publishing contract (draft v0.2)

Companion to [ADR 0003](../0003-central-app-publishing-contract.md). This is what `vendor-api` (the **producer**) sends and what the central app (the **receiver**, `shazlo-server`) must implement.

Status (2026-11-19): `vendor-api` produces exactly this (the outbox, the worker and the nightly reconciliation) and [`services/central-stub`](../../../services/central-stub/README.md) receives it, and both are tested against the schemas and examples here. The contract stays a draft until the central-app team has confirmed the answers in the ADR (section 7 below).

Machine-readable parts: [`openapi.yaml`](openapi.yaml), [`schemas/`](schemas), [`examples/`](examples).

## 1. Scope

Only **approved** content leaves `vendor-api`. Six event types, about four kinds of fact (a brand page, a product, a vendor's status, a vendor's commission), are published:

| Event type | Aggregate | Meaning |
| --- | --- | --- |
| `brand_profile.published` | `brand_profile` | The approved brand page (a new approved version replaces the previous one) |
| `brand_profile.unpublished` | `brand_profile` | The brand page must no longer be shown |
| `product.published` | `product` | The approved product (a new approved version replaces the previous one) |
| `product.unpublished` | `product` | The product must no longer be shown (withdraw) |
| `vendor.status_changed` | `vendor` | The vendor was approved, rejected or suspended. A suspension hides all of the vendor's products |
| `vendor.commission_changed` | `commission` | The vendor's commission rate was approved or set. **Not yet agreed with the central app ([#179](https://github.com/shazlo/Shazlo_vendor_portal/issues/179))** |

Every event carries the **full current state** of its aggregate, not a delta. That is what makes retries, duplicates and skipped events safe.

**Not in this contract**

- **Stock counts.** The central app owns stock. How a vendor sets stock is a separate contract (a command to the central app) and is out of scope here.
- **Contact details** (phone, email, founder name). They are never published.
- Orders and payments.

## 2. Transport and signing

`POST {CENTRAL_API_URL}/internal/v1/events` with `Content-Type: application/json`. The body is one event (section 3).

### Headers

| Header | Value |
| --- | --- |
| `X-Shazlo-Key-Id` | Which shared secret signed the request (for example `k1`). Supports rotation |
| `X-Shazlo-Timestamp` | Unix time in seconds when the request was signed |
| `X-Shazlo-Signature` | `v2=` followed by the lowercase hex of `HMAC_SHA256(secret, signing_string)` (below) |
| `Idempotency-Key` | The `event_id` from the body (events only) |

Every request carries the three `X-Shazlo-*` headers, including `GET /internal/v1/versions`, whose body is empty.

### Signing (producer)

1. Serialise the event to JSON **once**. These exact bytes are both signed and sent. A `GET` has an empty body.
2. `signing_string = "v2" LF timestamp LF method LF target LF body_bytes`, where `LF` is one newline byte (`0x0A`):
   - `timestamp`: the same decimal digits as in `X-Shazlo-Timestamp`;
   - `method`: in upper case (`POST`, `GET`);
   - `target`: the canonical path and query (below).
3. `signature = "v2=" + hex(HMAC_SHA256(secret_for_key_id, signing_string))`.

#### Canonical path and query

Start from the path and query **as they are on the request line**, percent-encoding included.

1. The path is used as it is: no decoding, no re-encoding, no removing of `.`, `..`, `//` or a trailing `/`. It is the whole path, including any prefix in `CENTRAL_API_URL`.
2. If there is no query, or it is empty, `target` is the path alone, with no `?`.
3. Otherwise split the query on `&` only. Keep every piece as it is, including empty ones and those without `=`.
4. Sort the pieces by name (the bytes before the first `=`, or the whole piece), comparing bytes. The sort is **stable**: pieces with the same name keep the order they were sent in.
5. `target = path + "?" + pieces joined with "&"`.

So parameters with different names may arrive in any order, and any other change (another value, another encoding, a parameter added, removed or repeated) breaks the signature. A method, path or query containing a newline is refused, which is why the fields cannot run into each other.

A receiver behind a proxy must verify the path and query the producer sent. A proxy that strips a prefix or re-encodes the URL makes every request fail with `bad_signature`.

#### What is not signed

The host and the headers, including `X-Shazlo-Key-Id` and `Idempotency-Key`. Each environment has its own secret, so a request cannot be moved between environments, and `Idempotency-Key` must equal the signed `event_id`.

### Verification (receiver)

1. Look up the secret for `X-Shazlo-Key-Id`. Unknown key: `401`.
2. Reject if `abs(now - timestamp)` is more than **60 seconds** (`401`, `stale_timestamp`).
3. Recompute the signature from the method, the path and query, and the **raw bytes as received** (never over re-serialised JSON) and compare with a **constant-time** comparison. Mismatch: `401`, `bad_signature`.
4. Only then parse the JSON, validate it against the schema (`422` on failure), and apply the rules in section 5.

### Migration from v1

`v1=` is `HMAC_SHA256(secret, timestamp + "." + raw_body)`. It does **not** cover the method, path or query. Producers send only `v2=`, never both (a `v1=` signature on the wire is what an attacker would want).

1. The receiver accepts `v2=`, and `v1=` as well. This must be deployed **before** a producer that sends `v2=`: a v1-only receiver answers `401` and the producer pauses publishing (no event is lost).
2. Every producer instance moves to `v2=`.
3. When the receiver has seen no accepted `v1=` request for a day (so it should log each one), it stops accepting `v1=` and answers `401`, `malformed_signature`. v1 is then removed from this contract.

**While `v1=` is accepted**, the headers of a captured v1 request are still good for 60 seconds on any method, path and query with the same body; a captured v1 `GET` therefore reads any page of any aggregate type. A captured `v2=` signature cannot be turned into a `v1=` one, because no v2 signing string is a v1 signing string (those start with a digit).

### Replay protection

A captured request is useless after about a minute (timestamp window). Inside that window it can only be repeated as it was: a repeated event changes nothing, because the receiver de-duplicates on `event_id` (section 5), and a repeated `GET` returns the same page as the store is at that moment. The receiver keeps `event_id` values for at least **30 days**.

### Key rotation

Two keys may be active at once. The producer starts signing with the new `key_id`; the receiver accepts both until the old key is retired. Secrets are generated with at least 32 random bytes and are never committed.

### Worked example (test vector)

Use this to test an implementation. The secret is a test value only.

```
secret:         shazlo-contract-test-secret-not-for-production
key id:         k1
timestamp:      1792750800
body (371 bytes, exactly):
{"event_id":"d2c8a7b1-3e5f-4092-8b4c-6f9e1d8b2c35","type":"brand_profile.unpublished","version":4,"occurred_at":"2026-10-24T08:00:00Z","producer":"vendor-api","aggregate":{"type":"brand_profile","id":"3f0c8a52-6b0e-4a8b-9c1d-2a7d5e9b1c10"},"payload":{"vendor_id":"3f0c8a52-6b0e-4a8b-9c1d-2a7d5e9b1c10","reason":"vendor_suspended","unpublished_at":"2026-10-24T08:00:00Z"}}

signing string: "v2\n1792750800\nPOST\n/internal/v1/events\n" + body
signature:      v2=2b5e7c6277d7aecbd8f30ea647db492a922b5b7106641f541799f01fad3487e2
```

The request:

```
POST /internal/v1/events HTTP/1.1
Content-Type: application/json
X-Shazlo-Key-Id: k1
X-Shazlo-Timestamp: 1792750800
X-Shazlo-Signature: v2=2b5e7c6277d7aecbd8f30ea647db492a922b5b7106641f541799f01fad3487e2
Idempotency-Key: d2c8a7b1-3e5f-4092-8b4c-6f9e1d8b2c35
```

A `GET`, with the parameters sent out of order (same secret and timestamp, empty body):

```
request:        GET /internal/v1/versions?limit=500&cursor=3f0c8a52-6b0e-4a8b-9c1d-2a7d5e9b1c10&aggregate_type=product
signing string: "v2\n1792750800\nGET\n/internal/v1/versions?aggregate_type=product&cursor=3f0c8a52-6b0e-4a8b-9c1d-2a7d5e9b1c10&limit=500\n"
signature:      v2=ce74a01896768d4b8905349772d44329f692724e82b07d323a46bc149dc83999
```

For the migration only, the v1 signature of the same event body:

```
signing string: "1792750800." + body
signature (v1): v1=634f5e1066ac490d1e347ddf886c874a5083ec5f01b38c706c069e3056470785
```

## 3. Envelope

| Field | Type | Rule |
| --- | --- | --- |
| `event_id` | UUID | Unique per event |
| `type` | string | One of the six event types (section 1) |
| `version` | integer, at least 1 | Monotonic per aggregate. Increases with every publish or unpublish of that aggregate |
| `occurred_at` | RFC 3339 time | When the decision happened |
| `producer` | `"vendor-api"` | Constant |
| `aggregate` | `{ type, id }` | `type` is `brand_profile`, `product`, `vendor` or `commission` (a commission's `id` is the vendor's); `id` is a UUID |
| `payload` | object | Depends on `type` (section 4) |

Schema: [`schemas/envelope.schema.json`](schemas/envelope.schema.json).

## 4. Event payloads

Money is always an **integer number of paise** (1 INR = 100 paise). Times are RFC 3339 in UTC. Image URLs are HTTPS (Cloudinary).

### `brand_profile.published`

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `vendor_id` | UUID | yes | |
| `slug` | string | yes | Lowercase letters, digits and hyphens |
| `brand_name` | string | yes | |
| `tagline` | string | no | At most 160 characters |
| `about` | string | no | At most 4000 characters |
| `logo_url`, `banner_url` | HTTPS URL | no | |
| `website_url` | HTTPS URL | no | A domain name straight after `https://` (punycode for letters outside a-z): no user name, password, port or IP address |
| `instagram_handle` | string | no | Without `@` |
| `categories` | string[] | yes | At least one, unique |
| `price_range` | `{ min_paise, max_paise }` | yes | `max_paise` is at least `min_paise` |
| `published_at` | time | yes | |

### `brand_profile.unpublished`

`vendor_id`, `reason` (`withdrawn`, `vendor_suspended`, `rejected_after_publish`), `unpublished_at`.

### `product.published`

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `product_id`, `vendor_id` | UUID | yes | |
| `sku` | string | yes | Unique per vendor |
| `title` | string | yes | |
| `description` | string | no | |
| `category` | string | yes | |
| `subcategory` | string | no | |
| `gender` | `women`, `men`, `unisex` | yes | |
| `fabric` | string | no | |
| `variants` | array | yes | At least one |
| `images` | array | yes | 1 to 10, ordered by `position` |
| `weight_grams` | integer | no | |
| `returnable` | boolean | yes | |
| `return_window_days` | integer 0 to 30 | when `returnable` is true | |
| `published_at` | time | yes | |

Each **variant**: `variant_id` (UUID), `sku`, `size` and `color` (optional), `price_paise` (at least 1), `mrp_paise` (at least `price_paise`). **No stock field.** Each **image**: `url`, `position` (from 1), optional `alt`.

### `product.unpublished`

`product_id`, `vendor_id`, `reason` (`withdrawn`, `archived`, `back_in_review`, `vendor_suspended`, `rejected_after_publish`), `unpublished_at`.

### `vendor.status_changed`

`vendor_id`, `status` (`approved`, `rejected`, `suspended`), optional `reason`, `changed_at`.

### `vendor.commission_changed`

`vendor_id`, `commission_bps` (0 to 4000; 1500 is 15%), `effective_from` (when this rate came into force). The receiver uses the rate for new orders. The aggregate is `commission`, its id the vendor's, so its versions are separate from the vendor's status. Sent only while the vendor is approved; a rate agreed before that, or during a suspension, is sent when the vendor is approved. **Proposed: the central app has not agreed it yet** (#179), and must accept it, and `aggregate_type=commission` on `/versions`, before the producer is deployed.

## 5. Delivery rules

### Idempotency
The receiver stores every `event_id` it has handled. A repeat returns `200` with `"status": "duplicate"` and changes nothing. The same `event_id` with a **different** body returns `409`.

### Ordering
There is **no global ordering**. Per aggregate, `version` increases. The receiver keeps the highest version it has applied for each aggregate and answers `200` with `"status": "stale"` (changing nothing) to an event whose version is not higher. Because events carry full state, skipping a missed event is safe.

The producer sends events of **one aggregate one at a time, in version order**. An event for another aggregate never waits for it.

### Responses

| Status | Meaning | Producer action |
| --- | --- | --- |
| `200` | `accepted`, `duplicate` or `stale` | Mark sent |
| `400`, `409`, `413`, `422` | Permanent problem | Mark `dead` immediately and alert |
| `401` | The key is wrong, which says nothing about the event | Keep the event (pending, no attempt used up). After 5 consecutive `401` responses the producer pauses publishing and alerts, and tries one event now and then |
| `408`, `429`, `5xx`, network error or timeout | Temporary | Retry with backoff |
| Anything else (`403`, `404`, a redirect...) | Misconfiguration | Retry with backoff |

`429` honours `Retry-After`. The producer's request timeout is 10 seconds for each step and 30 seconds for the whole request, and it follows no redirects.

### Retries and the dead letter
Delays after a failed attempt: 30 seconds, 2 minutes, 10 minutes, 1 hour, 6 hours, 12 hours, 24 hours, each with plus or minus 20% random jitter. After the 8th failed attempt (about two days) the event becomes `dead`: it stops retrying, raises an alert, and appears in the admin review screen with a **Retry** button. A dead event does not block later versions of the same aggregate, because those carry the full state.

### Reconciliation
Every night `vendor-api` calls `GET /internal/v1/versions?aggregate_type=...` (paged) and compares it with what it has published. For any aggregate where the receiver holds a lower version, or none, `vendor-api` re-sends the current state as a new event with a new `event_id`. An operator can also re-send the current state of one vendor, one product or everything at any time (the `resync` command), without asking the receiver.

## 6. Field mapping from the legacy models

The legacy Express and MongoDB models are a reference only (nothing is reused).

| Legacy field | Contract field | Notes |
| --- | --- | --- |
| `Brand.brand_name` | `brand_name` | |
| `Brand.website_or_instagram` | `website_url` or `instagram_handle` | Split by content |
| `Brand.product_type` | `categories` | Becomes a list |
| `Brand.price_range.min/max` | `price_range.min_paise/max_paise` | Rupees times 100 |
| `Brand.founder_contact`, `phone`, `email` | *not published* | Contact details stay in `vendor-api` |
| `Brand.status` | publish and unpublish events | The lifecycle is carried by events |
| `Product.productId` | `sku` | |
| `Product.name` | `title` | |
| `Product.category`, `subcategory` | `category`, `subcategory` | |
| `Product.price` | `variants[].price_paise` | Rupees times 100 |
| `Product.discount` | derives `variants[].mrp_paise` | **Confirm** whether `discount` is a percent or an amount |
| `Product.stock` | *not published* | Central app owns stock |
| `Product.color`, `size` | `variants[].color`, `size` | One variant per size and colour |
| `Product.material` | `fabric` | |
| `Product.gender` | `gender` | Normalise to `women`, `men`, `unisex` |
| `Product.imageUrl1..3` | `images[]` with `position` 1 to 3 | |
| `Product.weight` | `weight_grams` | **Confirm** the legacy unit |
| `Product.returnable` (text) | `returnable` (boolean) | |
| `Product.sellerId` | `vendor_id` | |
| `Product.status` | publish and unpublish events | |

## 7. Questions for the central-app team

Proposed answers are in [ADR 0003](../0003-central-app-publishing-contract.md#questions-to-confirm-with-the-central-app-team). The central app must confirm each before this contract is marked accepted.

## 8. Files

| File | Purpose |
| --- | --- |
| [`openapi.yaml`](openapi.yaml) | The ingest and reconciliation endpoints, headers and responses |
| [`schemas/envelope.schema.json`](schemas/envelope.schema.json) | The envelope |
| `schemas/<event type>.schema.json` | One schema per event type |
| `examples/<event type>.json` | One valid example per event type. Every example validates against its schema |
