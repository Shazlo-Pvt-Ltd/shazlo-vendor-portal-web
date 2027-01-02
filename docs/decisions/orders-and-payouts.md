# Orders, cash, payouts and the Core contract

Proposed by Claude at suryaraj09's request; see [the index](README.md). These screens have **no design**. The descriptions below are enough to build them from the existing kit and patterns; a later design may change the look. `portal` = `apps/vendor-portal/src`, `admin` = `apps/vendor-admin/src`, `api` = `services/vendor-api/vendor_api`.

The order routes come from #499 (`api/api/orders.py`, `api/api/admin_orders.py`). Read them as merged; the shapes may have changed. Core owns every order state: a screen never assumes a result. After an action, show what the answer says and refetch; the list follows when Core's event arrives. An unanswered action reads "This may have been saved. Refresh before trying again."

**For all order screens:** one shared wording for statuses (`placed` "New", `confirmed`, `shipped`, `delivered`, `cancelled`, `return_requested`, `returned`, `refunded`) and payment (`cod` "Cash on delivery", `upi_on_delivery` "UPI on delivery", `online`); money from paise with the existing formatter; times in India time; loading, empty, error and retry states; phone cards and laptop tables like the existing lists; buttons disabled while sending; demo-mode mocks; added to the device and accessibility tests.

## #459 Seller order screens

**Navigation.** "Orders" after Home in the phone tab bar, and after Products in the laptop sidebar, with the number of new orders (`portal/shell/AppShell.tsx`, `portal/copy/shell.ts`, `portal/app/paths.ts`, `portalRoutes.ts`). Routes `/orders` and `/orders/:id`. Owners and staff alike.

**Home.** When any order is `placed`, a card above the figures: "N new orders to confirm", the soonest "Confirm by" time, and a link to the list.

**List.** Tabs New, To ship (`confirmed`), Shipped, Delivered, Cancelled, All; newest first; paged. Each row or card: order number, placed time, total, "You receive" (`vendor_net_paise`), payment, status, and for new ones "Confirm by …" or "Overdue".

**Detail.**
- Header: number, status, confirm-by time.
- Items: photo, title, size, colour, quantity, price.
- Money: subtotal, delivery fee, total, commission (rate and amount), you receive. Use the server's figures; do not recompute.
- Customer: name and address; phone only when the server sends it, as a call link. When the account was deleted, say the details are no longer available.
- History from `/events`.
- Actions, one main button: `placed`: **Confirm order**, and Cancel. `confirmed`: **Mark as shipped** (a sheet with courier and tracking, both optional), and Cancel. Cancel needs a reason and a second press. Other states: none.
- `409 payment_pending`: "Waiting for the customer's payment." Other refusals: the server's message, and reload.

**Returns** are not built: Core publishes no return id yet (see below). A `return_requested` order shows its status and "Our team will contact you about this return."

**Done when:** a seller confirms and ships an order from a phone in demo mode and against vendor-api with a stand-in Core; another seller's order id shows "not found"; no phone number appears before confirmation.

## #460 and Q38: order operations in the Vendors module

**Q38 decision.** Admin pages in the Vendors module (`apps/vendor-admin`) calling vendor-api. SQLAdmin is not used for orders. This is Q38's own proposed default, and #499's routes are built for it.

**Module.** "Orders" in `apps/vendor-admin/public/shazlo-module.json`, routes `/orders` and `/orders/:id` (`admin/app/routes.tsx`). Same roles as the module today (`vendor_reviewer`, `super_admin`). **Flag:** that lets any reviewer refund and record money; limiting those two to `super_admin` is a later, easy change if wanted.

**List.** Tabs Needs confirmation, To ship, Shipped, Delivered, Cancelled, All. Columns: number, vendor, placed, total, payment method and status, order status; "Overdue" when `placed` past `confirmation_due_at`.

**Detail.** Items, money, vendor (link to the vendor page), courier and tracking, history. **No customer name, phone or address**: the admin database login cannot read them, and this does not change.

**Actions,** each a dialog that shows the amount and order number before sending:

| State | Action | Fields |
|---|---|---|
| `confirmed`, `shipped` | Courier details | courier, tracking (both required) |
| `shipped` | Mark delivered | optional note |
| `placed`, `confirmed` | Cancel | reason |
| `delivered`, payment `pending` | Payment collected | amount (filled with the total), reference (required) |
| Money received (`paid`) on a `delivered`, `returned` or `cancelled` order | Refund | amount (not above the total), reason |

Each refund dialog makes one new `Idempotency-Key` and reuses it when retrying that refund. Core has the final say on what is allowed.

**Backend still needed** (in the same pull request or one before it): `GET /v1/admin/orders/{id}` and `/{id}/events` without customer details, with a column grant for whatever the admin login cannot yet read, and the vendor's name on the list rows.

**Done when:** an admin takes a shipped cash order to delivered and collected, and refunds it, against a stand-in Core; a second click or a second admin does not repeat a refund.

## Q41: recording cash collected

**Decision.** The courier takes the cash and remits it to Shazlo. Ops press "Payment collected" **when the money has arrived**, not on delivery, with the amount and a reference (remittance or UTR number). Statements count only collected orders. UPI on delivery is recorded the same way. A short or over amount is not recorded: ops settle it with the courier first.

**Why.** It is Q41's own proposed default, and #460's action already carries it.

**Human input before real orders:** whoever runs ops confirms that the courier partner can remit this way (the partner is not named yet, Q6), and an accountant confirms what record must be kept.

## #463 How vendors are paid

**Answered on 2026-12-30 ([A11](answers-2026-12-30.md)):** vendors are paid by hand from the Razorpay dashboard (Azure DevOps work item 32). The proposal below is replaced.

**Decision.** Shazlo collects and pays each vendor from a **monthly statement**, by bank transfer or UPI made outside the system and recorded in it. Razorpay Route is not used. This is Q37's proposed default.

**Human input:** Naman picks the day of the month vendors are paid. An accountant answers GST on the commission, invoices, tax collected or deducted at source, and whether holding and paying out sellers' money needs any registration or agreement. **No real payout before that.** Building statements can start; the payout day is a setting with no default.

## #465 Statements and payouts

**Answered on 2026-12-30 ([A11](answers-2026-12-30.md)): no build.** Payouts are made by hand in Razorpay, so no statements or payout runs inside the portal. The rules below are kept for the record only.

**Rules.**
- One statement per vendor per calendar month, India time.
- An order enters the month in which it became eligible: delivered, payment collected, **and** 7 days past delivery (the return window), with no open return. An order is on one statement only.
- Each line uses the order's stored total, commission and `vendor_net_paise`. Never recompute from today's rate. Whole paise.
- A refund after an order was on a statement is a negative line on the next one. A negative total is carried forward, not paid.
- A draft for the current month is worked out on demand; a closed month is stored and never edited. Generating it twice makes one.
- "Paid" records the bank reference, date and admin, once: the second attempt answers `409`. It records a payment; it moves no money.
- Statements carry no customer details.

**Not yet settled** (needs the accountant or Naman): whether the delivery fee is part of the vendor's share (use Core's `vendor_net_paise` as it is), tax lines, and who bears return delivery.

**Seller screens** (owners only): in `/payouts`, under the existing payout details, a list of months (period, orders, net, "Due" or "Paid on … ref …") and `/payouts/:id` with a line per order (number, delivered date, total, commission, net), totals, and "Download CSV".

**Admin screens:** "Payouts" in the Vendors module, for `super_admin` only: pick a month; a list of vendors with net and status; a statement view; "Mark as paid" with the reference in a confirm dialog, showing the vendor's **masked** account. How the admin gets the full account number to pay is **not decided**: the admin login reads masked values only, and exposing more is a security change that needs its own decision.

**Done when:** a statement total equals the sum of its lines to the paisa; paying twice is refused; tests cover an empty month, a refund larger than the month's sales, a rate changed mid-month and midnight at month end in India.

## Core contract, signing and returns

**Answered on 2026-12-30 ([B1](answers-2026-12-30.md)):** the vendor portal and the app share a products table and an orders table in Supabase Postgres, and a products service comes later. See ADR 0012 (`docs/adr/0012-shared-supabase-products-and-orders-tables.md`). The signing decision below applies only while the push contract is used.

**Signing decision.** Both directions use ADR 0003's `v2=` signature (`X-Shazlo-*`), which covers the path. #482 already sends commands this way. #485 receives events using design 8.1, which leaves the path unsigned; change it to `v2=` in #485 or a follow-up **before Core builds against it**, and update [05](../05-api-design.md) 8.1. Each direction keeps its own secret. HTTPS stays required outside development.

**Built.** The receiver takes `v2=` only, and refuses the old form and `v1=`; [05](../05-api-design.md) 8.1 and [`contracts/`](../../contracts/README.md), with a test vector, describe it. Core has not accepted the form yet.

**Returns.** No return screens or actions until Core publishes returns with an id and the vendor they belong to (#499 explains why ownership cannot be checked today).

**Human input (the Core repository's owner):** accepts the signing form; `vendor.commission_changed` (#486); the order event and command field names (#485, #499); idempotency on refunds; and how returns are published. These are recorded in ADR 0003 (#179) only when Core has said so. **Meanwhile** build against the stand-ins in this repository; do not turn publishing or commands on against a real Core.
