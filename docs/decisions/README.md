# Decisions for open issues

**Answered on 2026-12-30:** the decision-makers answered Sections A and B. Their answers replace the proposals below where they differ: see [answers-2026-12-30.md](answers-2026-12-30.md). The index marks each changed row. Build only from a user story for the current sprint; an answer of "no business requirement yet" means build nothing now.

**Who decided:** Claude proposed these on 2026-12-27, at suryaraj09's request. They take effect when the pull request that adds this folder is merged. Nobody else has agreed to them by that alone. Where an issue names another person to choose (often Naman), a merged entry is the working default until that person says otherwise. Do not write anywhere that a person or team agreed unless they did.

**Checked against:** `main` at `33511dd6`, with open pull requests #481 to #486 and #497 to #500 read but not merged.

## Rules for whoever builds from this (people and coding agents)

1. **Check first.** Read the issue and its comments, `git log origin/main`, and `gh pr list`. The work may be done or in an open pull request. If it is, say so instead of building it again.
2. **One issue per pull request.** Branch from `origin/main` (`phase-N/<issue#>-<slug>`, see [ROADMAP.md](../ROADMAP.md)).
3. **Never merge.** Open the pull request and stop.
4. **Never record anyone's agreement**, tick a "choose" or "approve" box for someone, or close an issue that still needs a person.
5. **Test first**, and update the docs the change makes wrong, in the same pull request.
6. **Stop at a "Human input" line.** Build only what the entry says can start. Do not invent legal text, rates, domains, accounts, credentials, payment or tax rules, or what the Core team (the `shazlo-server` repository) accepts.
7. **No production settings or provider changes** from a pull request.
8. If the code no longer matches an entry, the code wins: say what differs in the pull request.

## Index

Status: **Ready** = ready to build. **Human** = needs a human input first (the entry says what, and what can start meanwhile). **No build** = the decision is to build nothing now.

Flags: 💰 money or spending, 🔒 security, 👤 personal data, ⚖️ legal, ↩️ costly to reverse.

| Issue | Decision in one line | Status | Depends on | Flags |
|---|---|---|---|---|
| [#437](catalog-and-review.md#437-stock-and-price-on-a-live-product) | **Answered:** no stock or price changes before 15 January; every change stays reviewed | **No build** ([A15](answers-2026-12-30.md)) | #482 for stock to Core | 💰🔒↩️ |
| [#441](catalog-and-review.md#441-price-range-on-the-brand-page) | **Answered:** not required | **No build** ([A16](answers-2026-12-30.md)) | after #481 | |
| [#439](catalog-and-review.md#439-size-chart-in-product-review) | Read-only admin route for the seller's size chart, and show it | Ready | | |
| [#438](catalog-and-review.md#438-vendor-approval-rules) | **Answered:** the question was not understood; ask again | Default built (#516); **needs a clearer question** ([A17](answers-2026-12-30.md)) | | 👤 |
| [#351](catalog-and-review.md#351-commission-precision-and-sent-back-comparison) | **Answered:** commission range and decimals come from the database. Sent-back comparison: dropped as the suggested option (2027-01-02), not an owner answer; reversible | **Precision: built** (#518) ([A18](answers-2026-12-30.md)); comparison: **No build** ([B10](answers-2026-12-30.md) was not an answer) | | 💰 |
| [#442](catalog-and-review.md#442-misleading-or-silent-wording) | Three wording and error fixes; no two-tab message | Ready | after #481 | |
| [#478](catalog-and-review.md#478-live-products-sent-back) | Show "Live · Changes sent back" | Ready | | |
| [#472](catalog-and-review.md#472-one-name-and-one-number) | Overview counts everything in review; "Home" and "All vendors" | Ready | | |
| [#471](catalog-and-review.md#471-save-bar-on-laptops) | No Save strip on a laptop for store and payout forms | Ready | | |
| [#449](catalog-and-review.md#449-contrast-on-the-empty-cover) | Darken the text | Ready | after #481 | |
| [#475](catalog-and-review.md#475-photo-uploads-per-hour) | 600 upload signatures an hour; registrations 2400 | Ready to build; check the image host's quota before deploying | | 💰🔒 |
| [#446](admin-and-shell.md#446-admin-names-in-the-vendors-module) | **Answered:** names come from Firebase once SSO exists; no store of internal users | **Waits for #402** ([B6](answers-2026-12-30.md)) | | 🔒👤 |
| [#447](admin-and-shell.md#447-admins-card) | Leave it out (confirmed: Entra already lists admins) | **No build** ([B11](answers-2026-12-30.md)) | | |
| [#443](admin-and-shell.md#443-copy-payload-inside-shazlo-one) | **Answered:** no way to copy API payloads on the screen; remove the button and the payload, take back the permission | **Built** (#517) ([B9](answers-2026-12-30.md)) | | 🔒 |
| [#468](admin-and-shell.md#468-opening-a-vendors-website) | **Answered:** no business requirement yet | **No build** ([B8](answers-2026-12-30.md)) | | 🔒 |
| [#473](admin-and-shell.md#473-two-admins-changing-the-same-thing) | **Answered:** cannot happen, only one person has access to each page | **No build** ([B7](answers-2026-12-30.md)) | after #484 | 💰🔒 |
| [#476](admin-and-shell.md#476-change-an-admins-name) | Offer "Change name" in Admins & roles | Ready | after #484 | |
| [#402](admin-and-shell.md#402-microsoft-single-sign-on) | **Answered:** Firebase Authentication with Microsoft (Entra ID) as the provider; roles from Entra groups | Human: Firebase project, tenant and groups ([B2](answers-2026-12-30.md)) | | 🔒👤↩️ |
| [Q38 / #460](orders-and-payouts.md#460-and-q38-order-operations-in-the-vendors-module) | Order pages in the Vendors module; SQLAdmin is not used | Ready (mock data first) | #499 | 💰👤 |
| [#459](orders-and-payouts.md#459-seller-order-screens) | Orders list, detail, confirm, cancel, ship; returns later | Ready (returns wait for Core) | #499 | 👤 |
| [Q41](orders-and-payouts.md#q41-recording-cash-collected) | Ops record "payment collected" when the money reaches Shazlo, with a reference | Ready (same build as #460) | #499 | 💰⚖️ |
| [#463](orders-and-payouts.md#463-how-vendors-are-paid) | **Answered:** paid by hand from the Razorpay dashboard | **No build** ([A11](answers-2026-12-30.md)) | | 💰⚖️↩️ |
| [#465](orders-and-payouts.md#465-statements-and-payouts) | **Answered:** not needed; payouts are made by hand in Razorpay | **No build** ([A11](answers-2026-12-30.md)) | #463, #499 | 💰⚖️👤↩️ |
| [#179, #455 to #458](orders-and-payouts.md#core-contract-signing-and-returns) | **Answered:** a shared products table and a shared orders table in Supabase Postgres; a products service later | Human: schemas, project, credentials ([B1](answers-2026-12-30.md), ADR 0012) | #482, #485, #486, #499 | 🔒↩️ |
| [#444](launch-and-business.md#444-hosting-domains-email-and-images) | **Answered:** `shazlo.store`; Cloudinary; email "much later" (but sign-up sends email); hosting not answered | Human: hosting, and the email question again ([A6](answers-2026-12-30.md)) | | 💰🔒👤↩️ |
| [#350](launch-and-business.md#350-production-module-registry) | Proposed host names; commit the registry once confirmed | Human: confirm names | #444 | 🔒 |
| [#451](launch-and-business.md#451-seller-terms-and-commission-pages) | **Answered:** unclear ("A11 answers this query I hope"); ask again | **Needs a clearer question** ([A12](answers-2026-12-30.md)) | | ⚖️💰 |
| [#452](launch-and-business.md#452-help-and-support) | **Answered:** wait for a business requirement or user story | **No build** ([A23](answers-2026-12-30.md)) | | |
| [#453](launch-and-business.md#453-ab-testing) | Not until the portal is live with steady sign-ups | No build | #444 | 👤⚖️ |
| [#462](launch-and-business.md#462-razorpay-and-the-launch) | The launch does not wait for Razorpay | Human: documents and keys | | 💰⚖️ |
| [#494](launch-and-business.md#494-real-safari-failure) | A test-only run without the COOP header is allowed; production headers stay | Ready | #498 | 🔒 |
| [#422, #286](launch-and-business.md#422-and-286-repository-and-history-settings) | **Answered (A4, A5):** new accounts are used; asked which setting: Dependency graph | Human: a repository admin ([A5](answers-2026-12-30.md)) | | 🔒 |

## What each decision unblocks

| Decision | Unblocks |
|---|---|
| #437 | #456 (stock routes) |
| #438 | closing #296 and #291 |
| #439, #351 | closing #295 and #291 |
| #446 | names in the review history left over from #295 and #296 |
| Q38, Q41 | #460, then #461 |
| #459 layout | #459, then #461 |
| #463 | #465 |
| #465 layout | #465 |
| #444 | #350, #454, #300, #453 (later) |
| #462 | #464 |
| #476 | closing #476 |
| #494 | a green Safari job |

The other decisions unblock only their own issue.

## Open issues with nothing to decide

| Issue | What it waits for |
|---|---|
| #291, #295, #296 | #437 to #439, #351 and #446 above, then a person checks and closes them |
| #300 | #483, then #350 and #444 |
| #338 | #500, then #350, and suryaraj09's own word on `packages/shell-protocol/src/summary.ts` (nobody can give it for them) |
| #286, #348 | A person with provider access rotates credentials |
| #349 | A repository admin turns on Dependency graph |
| #454 | A person with real phones, after #444 |
| #461 | The Core service running beside this one |
| #464 | Razorpay test keys (#462) |

## Suggested build order

This order predates the [2026-12-30 answers](answers-2026-12-30.md). Skip every item the index now marks **No build**, **Waits** or **Needs a clearer question**.

First let the open pull requests land, in this order where it matters: #486, then #485 (its migration must follow #486's `0022`, not `0021`, see #494), then #482, then #499. #481, #483, #484, #498 and #500 are independent of those.

1. **Small and independent:** #478, #472, #449, #471, #442, #475, #351, #443, #439.
2. **Behaviour and safety:** #473, #476, #438, #441, #468, #446.
3. **Stock and price:** #437 stock, then #456's stock routes, then #437 price.
4. **Orders:** #459 and #460 (one pull request each), after #499.
5. **Launch:** #452, #451 (when the text arrives), #444 files, #350.
6. **Money:** #465, after #463 is confirmed.
7. **Later:** #402.

Within a step, two pull requests that touch the same file should go one after the other.

## Overlap with open pull requests

| Pull request | What it touches | Affects |
|---|---|---|
| #481 | Product editor, `PriceSection.tsx`, brand editor and `fields.tsx`, Review status | #437, #441, #442, #449 |
| #482 | Command client for Core | #437, #456 |
| #483 | Shazlo One end-to-end tests, `ROADMAP.md` | #446, #468, #443 |
| #484 | Route descriptions in vendor-api and identity-api, generated clients | #473, #476 |
| #485 | Order copy, events app, migration | #459, #460, #465, signing |
| #486 | Commission event, migration | #455, #473 |
| #498 | Safari test diagnostics | #494 |
| #499 | Order actions and routes (contains #482 and #485) | #458 to #460, #465 |
| #500 | Worker login check | #338, #437 (the worker) |
| #497 | Vite dev proxy | none |

New migrations take the next free number at the time of the pull request. There must be exactly one Alembic head.

## When an entry changes

Change it in a pull request, and say who asked. When a person confirms or overrides an entry, record it only from their own statement (a comment, a review), with a link.
