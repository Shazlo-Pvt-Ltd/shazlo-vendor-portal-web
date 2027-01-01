# Catalog, review and seller-screen decisions

Proposed by Claude at suryaraj09's request; see [the index](README.md) for status, rules and order. Paths are from the repository root. `portal` = `apps/vendor-portal/src`, `admin` = `apps/vendor-admin/src`, `api` = `services/vendor-api/vendor_api`. After changing a route, regenerate the OpenAPI files and app types with the repository's commands (never by hand), and keep demo mode (`portal/mocks`) behaving the same.

## #437 Stock and price on a live product

**Answered on 2026-12-30 ([A15](answers-2026-12-30.md)): no build.** No stock or price changes before 15 January; every change to a live product stays reviewed. The proposal below is kept for the record only.

**Decision.** On a product that is live, a change to the **stock, selling price or MRP of a size that is already live** applies at once. Everything else still waits for review: title, description, photos, category, gender, colours, material, returns, and adding, removing or renaming a size.

**Why.** It is what the documents already record ([open-questions.md](../open-questions.md) Q11 and Q39, [02](../02-user-flows.md), [05](../05-api-design.md) 5.3). Today's code sends everything to review, so every stock update needs an admin.

**Risk to accept.** A seller can change a live price with no review. No price-change limit is added; adding one later is easy.

**How.** Submitted revisions are frozen by database triggers (migrations `0006`, `0021`), and the seller login may not move `live_revision_id` or write publish events (`0017`, `0018`). **Do not loosen any of that.** Instead:

- A new table of current values per live variant (stock, price, MRP, who, when) and an append-only history of changes. The effective live value is that row, or else the live revision's.
- A seller route that changes them, limited to the seller's own live variants, with `expected_version`, MRP not below price, and a rate limit.
- Price and MRP: the **worker** publishes. It raises `products.version` (it may already) and writes `product.published` to the outbox, with the effective values. Its database login needs the new grants, in the migration.
- `load_product_snapshot` in `api/services/central_events.py`, reconciliation and resync, the seller product list and the admin's "live" comparison all read effective values.
- Approving a later revision keeps a current value changed after that revision was submitted, and drops older ones.
- Stock is not in the publishing event. It goes to Core with the command client from #482 (#456). Until that is built, the value is only stored.
- Portal editor (`portal/screens/products/editor/`, `portal/copy/productEditor.ts`): for a live product, these three fields save directly, and the wording says so ("Stock and price changes apply at once. Other changes wait for review.").

**Two pull requests:** stock first, then price and MRP.

**Done when** tests show: a stock or price change on a live product is effective without a review; a price change queues exactly one `product.published` with the new price; a title change still opens a review and the live title is unchanged; another seller's variant answers 404; a suspended vendor publishes nothing; the seller database login still cannot publish.

**Unblocks:** #456.

## #441 Price range on the brand page

**Answered on 2026-12-30 ([A16](answers-2026-12-30.md)): no build.** A price range is not required. The proposal below is kept for the record only.

**Decision.** Require it. Both prices must be above 0, and the highest not below the lowest, before a brand page can be sent for review **and** before it can be approved. Add "Lowest price (₹)" and "Highest price (₹)" to the seller's brand page editor. Saving a draft without them stays allowed.

**Why.** The contract requires `price_range`, and no screen lets a seller enter it, so the event carries 0 to 0. Requiring it needs no change to the contract and no agreement from Core.

**Change:** `portal/screens/brand/BrandEditor.tsx` and `schema.ts`, `portal/copy/brand.ts`, `portal/api/adapters/brand.ts`, `api/services/brand_profiles.py` (submit), `api/services/review_decisions.py` (approve), mocks and seed data.

**Already saved brands:** they fill it in the next time they send the page. Before the first real publishing, run `SELECT vendor_id FROM brand_profiles WHERE state = 'published' AND (price_min_paise = 0 OR price_max_paise = 0);` and ask those sellers to resubmit. A pending page without a range is sent back by the reviewer.

**Done when:** send and approve each refuse 0 or a reversed range with the field named; the editor shows the error on the field; a published event from a test has a real range.

## #439 Size chart in product review

**Decision.** Add `GET /v1/admin/vendors/{vendor_id}/size-charts/{group}` (read only, reviewer role) and show the chart on the product review screen.

**Why.** The screen already has the card (`SizeChartCard` in `admin/screens/review/ProductDetails.tsx`) and the admin login can already read `size_charts`.

**Note.** This is the seller's **current** chart, not a copy taken when the product was sent. Say so in the route's description.

**Change:** an admin router (mirror `api/api/size_charts.py`, mount on the admin app only), `admin/api/adapters/review.ts` (replace `size_chart: null`; map the product's category to a size group the same way the seller side does), `admin/api/queries.ts`.

**Done when:** a saved chart shows; an unsaved one shows the screen's existing "no chart" text; the seller app does not serve the route.

## #438 Vendor approval rules

**Answered on 2026-12-30 ([A17](answers-2026-12-30.md)): not decided.** The question was not understood; ask again with an example of each check. The proposal below was built in #516 as a working default, which is not an agreement: change it if the answer differs.

**Decision.**
1. **Owner email:** an admin cannot change it. Show it read-only in the approval settings. The server already refuses a different address; keep that.
2. **Own work:** the reviewer confirms it with a required tick, "I checked that the Instagram or website shows their own work", when approving a **pending** application that has a link. It is not asked on reactivation.
3. **Blocked sellers:** not for launch. Show no such check.

**Why.** Changing a login address hands the account to someone else; the server cannot judge the link; there is no blocked list.

**Change:** `own_work_confirmed` on the approve request in `api/api/admin_vendors.py` and `api/services/vendor_accounts.py`, stored with the status event (new nullable column), required only as above; `admin/screens/vendors/detail/ApplicationTab.tsx`, `admin/copy/vendors.ts`, `apps/vendor-admin/openapi/proposed.yaml` (remove what is no longer proposed).

**Done when:** approve without the tick is refused by the API and the button explains why; the tick is stored; the email field cannot be edited; the checks card lists only server checks.

## #351 Commission precision and sent-back comparison

**Answered on 2026-12-30 ([A18, B10](answers-2026-12-30.md)).** Precision: the allowed range and decimals come from the database, not from code (built in #518). The sent-back comparison was not understood: leave it as it is and ask again. The proposal below is replaced.

**Decision.** Rates keep **two decimals** (1 basis point), which the card, the form and the database already accept; correct the "tenths" wording where found. The comparison with the sent-back version is **not built**: remove `sent_back` from `compare_label`.

**Why.** No migration and no stored rate changes. The reviewer can read the earlier reason in the history.

**Change:** `admin/api/model.ts`, `admin/screens/review/ProductDetails.tsx` (`CompareCard`), its copy; tests in `admin/lib/commission.test.ts` for 12.34%, and 12.345 refused. Check that the seller's proposal field accepts the same.

**Done when:** those tests pass, the portal, the admin card and the API accept the same values, and no code or copy mentions a sent-back comparison.

## #442 Misleading or silent wording

**Decision.**
1. In `admin/copy/dashboard.ts` and `publishing.ts`: "Failed events retry a few times on their own, then wait for you." (keep the rest of each sentence).
2. MRP below the selling price: show the field error when the seller leaves either price field, and do not say "Saved" while it shows.
3. Two tabs editing the same field: **no new message** for launch. The last save wins; different fields are already both kept (`putContent` in `portal/api/queries.ts`).
4. In `admin/api/http.ts` and `apps/shazlo-one/src/api/http.ts`: "We could not reach Shazlo. Check your connection, or try again in a minute."

**Done when:** the tests that assert the old strings assert the new ones, and a test covers the MRP case. Merge or rebase after #481, which edits `PriceSection.tsx`.

## #478 Live products sent back

**Decision.** In Products, a row with `status` approved and `working_state` `rejected` reads "Live · Changes sent back" (and the matching word when the account is still waiting for approval). It is not counted under "Needs changes".

**Change:** `portal/api/adapters/products.ts`, `portal/screens/products/status.tsx`, `portal/copy/status.ts`, mocks.

**Done when:** table and phone cards show it, with tests.

## #472 One name and one number

**Decision.** The Overview "In review" figure (laptop and phone) counts everything in review, the same number as the menu and Review status. The first page is "Home" everywhere in the portal. The vendor list is "All vendors" in the menu, page title, breadcrumb and back link; the module itself stays "Vendors".

**Change:** `portal/screens/overview/Overview.tsx` and `PhoneHome.tsx` (use the summary's `reviews_waiting`), `portal/copy/shell.ts` and `overview.ts`, `admin/copy/vendors.ts`.

**Done when:** a test with an edit to a live product in review shows one number in all three places, and the titles match.

## #471 Save bar on laptops

**Decision.** On laptop widths, the store forms and Payouts have no strip: Save sits under the last field at the form's right edge, as on change password. Phones keep the bar. The product editor is not changed.

**Change:** `portal/shell/StickyFooter.tsx` (an option, not a global change), `portal/screens/store/StoreSection.tsx` and the payouts screens, and a measurement in `apps/vendor-portal/e2e-devices/alignment.spec.ts`.

**Done when:** the button's right edge lines up with the form's at every laptop size, and phone screenshots do not change.

## #449 Contrast on the empty cover

**Decision.** Use a darker colour that the kit (`packages/ui/src/tokens.ts`) already has for "No cover image yet" (`portal/screens/brand/fields.tsx`), and delete the exception in `apps/vendor-portal/e2e-real/accessibility.spec.ts`.

**Done when:** the accessibility check passes with no exception (at least 4.5 to 1).

## #475 Photo uploads per hour

**Decision.** `rate_limit_asset_sign_user` 600 an hour, and `rate_limit_asset_register_user` 2400 an hour, which keeps the rule in `api/core/settings.py` that registration has room for every signature and its retries.

**Why.** 60 stops at the seventh product.

**Human input before deploying:** whoever owns the image host account checks that its plan's storage and API quotas allow this. Registration calls the host's Admin API, whose quota is shared by the whole account.

**Change:** `api/core/settings.py`, `services/vendor-api/tests/test_settings.py`, `services/vendor-api/README.md` (limits table).

**Done when:** tests assert the new values.
