# Shazlo backend (legacy)

A Node.js/Express backend with MongoDB for the consumer waitlist, brand registration, catalog upload and the old seller approval screens. **It is the legacy service**: the rewrite replaces its vendor and admin parts with `services/vendor-api` and `services/identity-api` and leaves it untouched until Phase 8 of the [roadmap](../docs/ROADMAP.md). It has no authentication, so the admin and upload endpoints below are **off by default**: they are mounted only when `LEGACY_ADMIN_ENABLED=true`, which is for local development. On a deployed service leave it unset; those routes then answer `404`, and the server refuses to start with it on. Every route that touches the database is rate-limited per client address (see [Rate limits](#rate-limits)).

## Prerequisites

- Node.js (see the `engines` field of the root `package.json`)
- A MongoDB database (Atlas or local) for running it; the tests start their own

## Installation

1. **Install dependencies:**

   ```bash
   npm ci
   ```

2. **Environment setup:** copy `.env.example` to `.env` and set `MONGODB_URI` (the connection string with your credentials) and, for image uploads, the three `CLOUDINARY_*` values. `PORT` defaults to 5000. Behind a proxy (Render), also set `TRUST_PROXY` (see [Rate limits](#rate-limits)). The example sets `LEGACY_ADMIN_ENABLED=false`; change it to `true` in your local `.env` only, to mount the unauthenticated `/api/admin` and `/api/upload` routes that the legacy admin screen calls at its `VITE_ADMIN_API_URL` (`app/.env`; the example has `http://localhost:5000`). `CORS_ORIGIN` is a comma-separated list of allowed origins (for example `https://shazlo.store,https://www.shazlo.store`); spaces, trailing slashes and capital letters in an entry are ignored. Unset, every origin is allowed and the server logs a warning, which suits local development only: on a deployed service (Render sets `RENDER`; elsewhere, `NODE_ENV=production`) the server **refuses to start** until it lists every origin the site is served from. With `LEGACY_ADMIN_ENABLED=true` it must list at least one origin, or the server refuses to start: otherwise any website the developer visits could call the unauthenticated admin and upload routes and read the answers. Those routes also answer `403` to a browser request from any origin the list does not hold, because CORS alone only hides the answer: a multipart image upload or a bodiless approval is sent cross-origin without a preflight, so it would still run. A request with no `Origin` header (curl, a script) passes that check. The same setting keeps the routes on your own machine. The server refuses to start with it on a deployed service, or when `CORS_ORIGIN` lists anything but `localhost`, `*.localhost`, `127.0.0.1` or `[::1]`; it listens on `127.0.0.1` only, so a phone, a container or another computer cannot reach it (nor can a client that takes `localhost` to mean only `::1`); and the routes answer `403` to a request from another address or one whose `Host` header names anything else. The legacy app picks its screens by subdomain, so list the ones you open; the example's value, `http://localhost:5173,http://crm.localhost:5173,http://seller.localhost:5173`, covers its dev server. A value that lists no origin (such as `,`) is treated as unset, with a message that says it is empty. The list is matched exactly, so the server refuses to start, with a message naming the entry, on anything a browser origin can never match: `*` or any wildcard, `null` (it would let sandboxed frames and `file://` pages read every answer), and an entry that is not `http(s)://host[:port]` (no scheme, a path, a query, a fragment, or a user name or password). A default port (`:443`, `:80`) is dropped and a non-ASCII host is written in punycode, as browsers send them. `JWT_SECRET` is in the example file but no code reads it.

3. **Database setup:** none. Mongoose creates the collections on first use. With Atlas, allow your IP address in Network Access.

## Running the application

```bash
npm run dev     # nodemon
npm start       # node server.js
```

The server listens on port 5000 (or `PORT`), on `127.0.0.1` only when `LEGACY_ADMIN_ENABLED=true`. The Express application itself is `app.js`; `server.js` connects to MongoDB and starts listening.

## API endpoints

Mounted in `app.js`:

| Endpoint | What it does |
| --- | --- |
| `GET /api/health` | Health check |
| `POST /api/waitlist/add` | Add `{ name, email, gender, city }` to the waitlist. A repeated email stores nothing and gets the same `201` answer as a new one, so the answer does not say who has signed up |
| `POST /api/register-brand` | Register a brand; a repeated email (in any case, with any padding) answers `409` with `alreadyRegistered: true` and stores nothing, so the first registration stands (the form then points to connect@shazlo.store for changes). Unlike the waitlist's answer, this tells anyone whether an address is registered: the form needs it to say that the changes were not saved |
| `POST /api/upload/images` (only with `LEGACY_ADMIN_ENABLED=true`) | Upload images (multipart field `images`) to Cloudinary and return their URLs |
| `POST /api/upload/products` (only with `LEGACY_ADMIN_ENABLED=true`) | Save `{ products, sellerId }`; every product is stored as `pending` |
| `GET /api/admin/sellers` (all `/api/admin` routes: only with `LEGACY_ADMIN_ENABLED=true`) | List sellers |
| `GET /api/admin/products`, `GET /api/admin/products/:sellerId` | List products, or one seller's |
| `PUT /api/admin/products/:productId/approve`, `PUT /api/admin/products/:productId/reject` | Approve or reject a product |

There are no `/api/preregister/*` routes: an unmounted pre-registration router and its model were removed in #385.

## Rate limits

Each client address gets a budget per 15 minutes (`lib/rateLimits.js`):

| Class | Routes | Requests per 15 min |
| --- | --- | --- |
| Public forms | `POST /api/waitlist/add` and `POST /api/register-brand`, each on its own | 50 |
| Uploads (only with `LEGACY_ADMIN_ENABLED=true`) | `POST /api/upload/images` and `POST /api/upload/products`, together | 30 |
| Admin (only with `LEGACY_ADMIN_ENABLED=true`) | every `/api/admin` route, together | 300 |

Over the budget, a route answers `429` with `{ "message": "Too many requests, please try again later." }` and the `RateLimit` and `RateLimit-Policy` headers. `GET /api/health` and unknown routes are not limited: they do not touch the database. IPv6 clients are counted per /56, so one client cannot rotate through its own addresses. The counts live in the process's memory: a restart resets them, and running more than one instance would need a shared store.

The client address is Express's `req.ip`, which depends on **`TRUST_PROXY`**:

- **Unset** (local development, tests): the TCP peer. Behind a proxy this would make every visitor share the proxy's address and therefore one budget, so on Render (where `RENDER` is set) the server **refuses to start** without it. Set `TRUST_PROXY=false` to run there without trusting any proxy on purpose.
- **A hop count**: the address that many entries from the right of `X-Forwarded-For`, which the proxies add and the client cannot forge. A comma-separated list of proxy addresses or subnets (`loopback`, `10.0.0.0/8`) also works. **On Render, start with `2`**: a request goes client → Cloudflare → Render's proxy → app and arrives with `X-Forwarded-For: <client>, <Cloudflare edge>`, so `1` would make every visitor look like a Cloudflare address. Render does not remove an `X-Forwarded-For` the client sends, which is why the count must not be too high either. Render does not document the chain, so confirm it with the check below.
- `true`, or a subnet that covers every address (`0.0.0.0/0`, `::/0`), is **refused at startup**: it would trust an `X-Forwarded-For` that the client writes itself. Do not combine subnets that together cover the internet either.

To check the value after a deploy, without writing anything to the database (an empty body is refused before any query, but it still counts):

```bash
# From network A (for example a laptop on Wi-Fi): the 51st request answers 429.
for i in $(seq 1 51); do curl -s -o /dev/null -w "%{http_code}\n" -X POST -H "Content-Type: application/json" -d '{}' https://<service>/api/waitlist/add; done | sort | uniq -c
# Still on network A: a forged header must not get a fresh budget, so this must answer 429 too.
curl -s -o /dev/null -w "%{http_code}\n" -X POST -H "Content-Type: application/json" -H "X-Forwarded-For: 203.0.113.9" -d '{}' https://<service>/api/waitlist/add
# From network B (for example a phone on mobile data), within the same 15 minutes, the same
# request must answer 400, not 429.
```

If network B is also limited, `TRUST_PROXY` is too low (every visitor shares one budget): raise it by one. If the forged header gets a `400`, it is too high (clients choose their own budget): lower it by one.

## Other limits

- Request bodies are read only as JSON (`Content-Type: application/json`), which a browser sends cross-origin only after a CORS preflight. A urlencoded, multipart or `text/plain` body, which any website can make a visitor's browser post without one, is not read, so the forms answer it with `400`; the image upload alone reads multipart. JSON bodies: 100 KB, except `POST /api/upload/products` (5 MB, read only after its rate limit). Larger bodies answer `413`; compressed bodies are measured after decompression.
- Text in the public forms is capped, measured after trimming: on the waitlist `name` and `city` at 100 characters and `gender` at 50; on a brand `brand_name` and `product_type` at 100, `founder_contact` at 254 (it may hold an email address), `website_or_instagram` at 300 and `phone` at 40; every email at 254. A longer value answers `400` and nothing is stored. The schemas (`models/`) carry the same limits.
- `POST /api/register-brand`: the text fields must be strings, `email` a valid address, and `price_range` two numbers with `0 <= min <= max` (text such as `"500"` is refused). Anything else answers `400`. `Brand.email` has no unique index (older brands may share an address, and building one would fail), so identical registrations that arrive at the same time are queued in the process and only the first is stored; like the rate limits, that holds within one instance.
- `POST /api/upload/products`: `sellerId` must be a 24-character ObjectId and `products` a list of 1 to 1000 objects. Only the catalog columns of each row are kept (`productId`, `name`, `category`, `subcategory`, `brand`, `description`, `price`, `discount`, `stock`, `color`, `size`, `material`, `gender`, `imageUrl1` to `imageUrl3`, `weight`, `returnable`): the `_id`, upload time, seller and review fields are the server's. A row with a missing column or a value of the wrong type answers `400` and none of the batch is stored.
- `POST /api/upload/images`: at most 20 images of 5 MB each, declared as JPEG, PNG, WebP, GIF, AVIF or HEIC/HEIF (not SVG, which can carry script; a `.heic`/`.heif` file the browser could not name is accepted too), and at most 10 small text fields beside them. The declared type is the client's word, so each file must also start the way one of those formats does (an SVG or a PDF declared as `image/png` answers `415`, and nothing in the batch is uploaded), and Cloudinary is told to store only those formats.
- Only strings reach a database query: an object such as `{"$gt": ""}` in an email or id answers `400`. Mongoose's `sanitizeFilter` is on as a second line of defence.
- Errors answer in JSON without the underlying error text or a stack trace; the details go to the server log.
- Every response carries [helmet](https://helmetjs.github.io/)'s default security headers (`X-Content-Type-Options: nosniff`, a `Content-Security-Policy` that lets nothing run if an answer is opened as a page, `X-Frame-Options`, `Referrer-Policy: no-referrer`, `Strict-Transport-Security` and the cross-origin policies). They do not affect the site's CORS requests.

## Data models

`models/`: `Brand`, `Product` (status `pending`, `approved` or `rejected`) and `WaitlistUser`. What the rewrite takes from them is listed in the [roadmap](../docs/ROADMAP.md#what-carries-over-from-the-legacy-code).

## Environment variables read by the code

```env
NODE_ENV=development
PORT=5000
MONGODB_URI=your_mongodb_connection_string
TRUST_PROXY=
CORS_ORIGIN=
LEGACY_ADMIN_ENABLED=
CLOUDINARY_CLOUD_NAME=
CLOUDINARY_API_KEY=
CLOUDINARY_API_SECRET=
```

## Testing

```bash
npm test            # in backend/: the legacy-backend Vitest project (run `npm ci` at the repository root first)
npm test            # at the repository root: every Vitest project
```

The integration suite starts its own disposable MongoDB process (it downloads the binary on the first run) and never uses `MONGODB_URI`. See [the test strategy](../docs/testing.md).

## Deployment

There is no Dockerfile or deployment configuration for this service in the repository. It has no authentication: keep `LEGACY_ADMIN_ENABLED` unset, set `NODE_ENV=production` (Render is recognised without it), `CORS_ORIGIN` to the site's origins and `TRUST_PROXY` wherever it runs behind a proxy (its rate limits need it), and it is still not production-ready as it stands.
