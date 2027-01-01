# Launch and business decisions

Proposed by Claude at suryaraj09's request; see [the index](README.md). Nothing here authorises spending, creating an account, changing DNS or a repository setting.

## #444 Hosting, domains, email and images

**Answered on 2026-12-30 ([A6](answers-2026-12-30.md)):** the domain is `shazlo.store`; images stay on Cloudinary; email "is much later". Sign-up, password reset and staff invites send email, so the email question needs asking again. Hosting was not answered.

**Decision.**

| Item | Choice |
|---|---|
| Services (identity-api, seller app, admin app, worker), Postgres 16, Redis 7 | One small always-on VM with Docker Compose and a TLS reverse proxy (Caddy), as recorded in [open-questions.md](../open-questions.md) Q15 |
| Backups | Nightly dumps of both databases to object storage off the VM, and a restore tried once before launch |
| The three sites | Vercel (each app has a `vercel.json`) |
| Images | Cloudinary ([ADR 0005](../adr/0005-images-and-cdn.md)), new keys, never the leaked ones |
| Email | Any provider offering SMTP with TLS; the code needs nothing else |

**Human input (Naman, per [go-live.md](../go-live.md)):** which VM provider or the Azure VM, and the spend; control of the domain's DNS; the email provider and sender address; the Cloudinary account; where backups go; who holds each secret; who restarts it when it fails.

**Can start meanwhile:** a production Compose file and proxy config (not `docker-compose.yml`, which sets `ENV: dev`), backup and restore scripts, with placeholders only.

**Note.** One VM means one failure stops the seller and admin services. Moving to managed Postgres or a second VM later is possible but takes a migration.

**Done when:** `docs/go-live.md` can be followed from step 1 with a named owner for each item.

## #350 Production module registry

**Decision.** Proposed names, following the ones [architecture.md](../architecture.md) already uses under `shazlo.store`:

| Site or API | Proposed host |
|---|---|
| Seller portal / its API | `seller.shazlo.store` / `vendor-api.shazlo.store` |
| Shazlo One / identity-api | `one.shazlo.store` / `identity.shazlo.store` |
| Vendors module / admin API | `vendors.shazlo.store` / `vendor-admin-api.shazlo.store` |

This meets the two rules in go-live.md: each site and its API share a parent domain, and the module has its own origin.

**Human input:** Naman confirms or replaces the names. Do not commit a production registry before that; then add it beside `example.production.json` and set the variables #350 lists.

## #451 Seller terms and commission pages

**Answered on 2026-12-30 ([A12](answers-2026-12-30.md)): not decided.** The answer points at payouts (A11), not at the two pages. Ask again.

**Decision.** Two real pages on the public site, `/seller-terms` and `/seller-commission` (`app/src/App.jsx`). Do **not** point sellers at the consumer `/terms-of-service`: they accept these terms at sign-up.

**Human input:** the text of both, from Naman, with legal review of the terms. Whether any commission figure is published is Naman's call (Q1 says not until final). Sign-up should not open to real sellers before the terms page exists.

**Can start meanwhile:** the page layout and a test that each footer link opens a page with its own heading, on a branch. Do not merge a page with placeholder terms.

## #452 Help and support

**Answered on 2026-12-30 ([A23](answers-2026-12-30.md)): no build** until there is a business requirement or user story. The proposal below is kept for the record only.

**Decision.** A short page of expandable questions at `/help`, with the email address shown as selectable text, a "Copy" button and an email link. Only answer from what the product does:

- How long does review take? Usually within 24 hours.
- Why was my item sent back? The reason is on the item and in Review status.
- What photos do I need? Take the list from the product editor's own rules.
- How is commission set? You can propose a rate; it applies once Shazlo agrees it. Store details shows yours.
- How am I paid? Add your bank account or UPI ID in Payouts. (Say nothing about dates until #463 is confirmed.)

**Human input:** Naman checks the answers, that `partners@shazlo.store` receives mail, and the one working day promise. Until confirmed, drop the promise. **The page can be built now.**

**Change:** `apps/vendor-portal/src/copy/misc.ts`, `screens/misc/`, `config/support.ts`.

**Done when:** nothing says it is unfinished, it works on a phone, and the address can be copied.

## #453 A/B testing

**Decision.** Wait until the portal is live with steady sign-ups. Build no flags or tracking now. When revisited, first settle what visitors must be told and agree to (counsel). The screenshot tests already catch unintended changes.

## #462 Razorpay and the launch

**Decision.** The launch does not wait for Razorpay: cash and UPI on delivery first, as [go-live.md](../go-live.md) and Q2 already say.

**Human input:** who submits the business documents and by when, test keys for whoever runs Core, and who may switch online payments on. Keys never go in this repository.

## #494 Real Safari failure

**Decision.** A CI-only experiment may remove `Cross-Origin-Opener-Policy` from the **test preview server** in a draft pull request, to learn whether it causes the failure. That pull request is not merged. Production headers, time limits and tests stay as they are; any permanent header change is a new decision.

**Done when:** #494 records what the run showed. Someone should still open the deployed portal on a real iPhone.

## #422 and #286 Repository and history settings

**Answered on 2026-12-30 ([A4, A5](answers-2026-12-30.md)):** the new services use new accounts. The setting asked about is Dependency graph (Settings → Code security), for a repository admin.

**Decision.** Keep **one** required approval (two would stall a small team), and turn on the other protections #422 lists. Do **not** rewrite git history for the leaked credentials: rotation is what makes them useless, and copies already exist.

**Human input:** a repository admin changes the settings; the account owners rotate the credentials in #286 and #348. These are urgent whatever else waits.
