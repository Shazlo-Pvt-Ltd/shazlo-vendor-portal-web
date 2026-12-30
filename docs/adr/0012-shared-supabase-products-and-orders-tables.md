# 0012. Shared Supabase Postgres tables for products and orders, until a products service exists

- Status: accepted for the direction (decision-maker's written answer, 2026-12-30). The table schemas, the Supabase project, the credentials and the cut-over are **not defined yet** (see Open questions)
- Date: 2026-12-30
- Issues: #179 (this repository), #158 (the app's)
- Related: [0003-central-app-publishing-contract.md](0003-central-app-publishing-contract.md) (replaced in the interim for products and orders, see Consequences); [0008-commerce-in-core.md](0008-commerce-in-core.md) (Core owns orders and stock); [0011-vendor-portal-and-vendors-module-as-microservices.md](0011-vendor-portal-and-vendors-module-as-microservices.md) (a database login per app, the events app); [orders and payouts decisions](../decisions/orders-and-payouts.md#core-contract-signing-and-returns); [ROADMAP](../ROADMAP.md) Phases 4 and 11

## Context

Today vendor-api and the customer app's backend (Core, `shazlo-server`) each keep their own database and talk over signed HTTP:

- **Products and brand pages.** An approval writes an event to vendor-api's transactional outbox in the same transaction, and the worker pushes it, HMAC-signed, to Core's `POST /internal/v1/events` with retries, a dead letter and a nightly reconciliation against `GET /internal/v1/versions` (ADR 0003). `vendor.status_changed` and, since #455 (PR #486), `vendor.commission_changed` travel the same way.
- **Orders.** Core owns orders (ADR 0008). vendor-api receives Core's order events in its events app (`vendor_api.events_main:app`, port 8005) and keeps a read copy (`vendor_orders`, `vendor_order_items`, an inbox; #457, PR #485, migration 0023). Seller and admin actions are signed commands to Core (#458, PR #499, migration 0024's `vendor_order_actions`), through the command client from #456 (PR #482), which also sends stock.
- ADR 0003 was **never confirmed** by the central-app team (#179), so none of this has run against a real Core; it runs against `services/central-stub` and the stand-ins in this repository.

The question put to the decision-maker was "B1: both teams must agree the rules for sending products and orders between the two systems" (this repository's #179, the app's #158).

## Decision

The decision-maker's written answer of 2026-12-30, verbatim:

> For now: vendor portal and the app must use the same postgres products table in supabase postgres. The vendor portal will write to it and app will read from it. For orders, same approach vendor portal and the app must use the same postgres orders table in supabase postgres. Both will reading and writing to it. I feel user stories for orders in the vendor portal are due. Will be updated in ADO board after review with business. Actual approach in near future: there will be a separate products microservice with a products DB owned by it in supabase postgres and vendor portal and app will interact through it simply.

In short:

1. **Interim, products.** One products table in a Supabase Postgres database, shared by vendor-api and the app. vendor-api writes it; the app only reads it.
2. **Interim, orders.** One orders table in the same Supabase Postgres, shared. Both vendor-api and the app read and write it.
3. **Near future.** A separate products microservice owns a products database in Supabase Postgres; the vendor portal and the app go through it instead of sharing a table.
4. The vendor portal's order user stories are still to come, after a review with the business, on the ADO board.

Nothing else was decided: not the schemas, not who owns them, not the Supabase project, not the logins, not the date.

## Consequences

### What ADR 0003 no longer covers, once the shared tables are live

- **Products:** the push of `product.published` / `product.unpublished` to `POST /internal/v1/events`, its HMAC signing, and the reconciliation against `GET /internal/v1/versions`. The app reads the table instead. ADR 0003's questions about latency, rate limits, event size and key exchange (6, 8, 9, 12) stop applying to products.
- **Orders:** the order events from Core (#457), the order commands to Core (#458) and the read copy, since both sides use one orders table. This also changes ADR 0008's rule that only Core changes an order, for as long as the shared table lasts.
- **Not covered by the answer:** brand pages, a vendor's status (a suspension hides all its products), its commission rate (Core prices orders with it, #455) and stock (sent to Core by command, #456). Each either moves into shared tables or stays on ADR 0003's events and commands; that is an open question.

Until the cut-over nothing changes in the code: the outbox, the worker, the events app, the command client and `central-stub` stay as they are, and none is turned on against a real Core.

### What stays true

- **Only approved content reaches the app.** Drafts, pending revisions and rejected content stay in the vendor database. vendor-api writes a product to the shared table only when an approval commits, and changes it when a live product is archived or its vendor is suspended. The review flow, the revisions and the append-only audit trail do not change.
- **Never shared:** vendor contact details and payout details. Stock and commission stay out of the products table unless the open questions below decide otherwise.
- Money in integer paise (INR), times in UTC, ids as UUIDs, as vendor-api uses today. The shared schema should keep them.
- A seller sees only its own orders; a foreign order is "not found". The customer's phone is shown to a seller only after confirmation, and the admin app never reads the customer's name, phone or address (migration 0024's column grants). The shared orders table has to keep these rules with its own grants or row-level security, because vendor-api's grants do not reach Supabase.

### Writing to a second database

The vendor database and Supabase are two databases, so an approval and the write to the shared table cannot be one transaction. Writing to Supabase inside the approval request is the dual write ADR 0003 rejected: if Supabase is down, the approval fails, or commits without the write. The safe path is the one already built: the approval writes the outbox row in its own transaction, and the worker applies it to the shared table, with the same retries, dead letter and Retry button. An upsert that only applies a higher `version` keeps retries and out-of-order deliveries harmless, and the nightly reconciliation compares the vendor database with the shared table directly. This is a proposal for the implementation, not part of the decision.

### Risks

- **Two writers on one orders table.** Without agreed rules, one side can overwrite the other's change. Needed: which columns each side may update, which status transitions each side may make (for example the seller confirms and ships; the app places and records payment), a `version` column checked on every update, a database check or trigger that refuses any other transition, and a record of who changed what. vendor-api's `vendor_order_actions` can keep being that record on its side.
- **Credentials and least privilege.** vendor-api needs its own Supabase Postgres login, never a superuser, the table owner or Supabase's service-role key. Following ADR 0011, a login per app: the worker writes the products table (insert and update, no delete, since an unpublished product is hidden, not deleted); the seller and admin apps read orders and update only their agreed columns. The logins and the connection string live in the secret manager (the hosting and its secret manager are still open).
- **Supabase's data API.** Supabase can serve tables to its own client roles over HTTP. The shared tables must not be writable that way: row-level security on them, or a schema the data API does not expose. To be checked when the project exists.
- **Who owns the schema.** One side must own the shared tables' migrations; the other side's code must tolerate an added column. A breaking change needs both teams. Until an owner is named, vendor-api adds no migration for them.
- **Tests and local development.** `central-stub` and the ADR 0003 contract tests (`test/contracts/publishing.test.js`, `services/vendor-api/tests/test_central_contract.py`) keep guarding the event format while it is in use. After the cut-over they give way to a local Postgres standing in for the shared tables (for example a schema in `docker compose`) and tests against a checked-in copy of the shared schema. The events app and its `vendor_receiver` role, the read copy and the order commands are removed only when the shared orders table replaces them.
- **The interim is temporary.** Code that reads or writes the shared tables should sit behind one module in vendor-api, so the move to the products service changes one place.

## Open questions

For the owner and the Core (app) team. Nothing is recorded as agreed until they say so.

1. The products and orders table schemas, and which side owns their migrations.
2. The Supabase project, environments (development, staging, production) and connection details.
3. vendor-api's Supabase role or roles and their grants.
4. Which orders columns and status transitions vendor-api may write, and which the app may.
5. Whether brand pages, vendor status, commission and stock move into shared tables or stay on ADR 0003's events and commands.
6. Timing against the 15 January 2027 release: the shared tables before it, or the current contract with the stand-ins until after.
7. What happens to ADR 0003: superseded, or kept as the basis for the products service's API.
8. Whether orders also get their own service in the near future, as products will.
9. The vendor portal's order user stories, pending on the ADO board after the review with the business.

## Alternatives considered

- **Keep ADR 0003's signed events and commands.** Built and tested on vendor-api's side, but the central-app team never confirmed it, and the decision-maker chose shared tables for now.
- **The products service now.** The stated target, but not built yet; the shared tables are the step before it.
