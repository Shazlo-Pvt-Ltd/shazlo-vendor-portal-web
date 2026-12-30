# Admin and Shazlo One decisions

Proposed by Claude at suryaraj09's request; see [the index](README.md). `admin` = `apps/vendor-admin/src`, `shell` = `apps/shazlo-one/src`, `protocol` = `packages/shell-protocol/src`.

Changes to the module frame or the protocol are security changes: update [ADR 0001](../adr/0001-iframe-postmessage-protocol.md) in the same pull request, add only optional or new messages (no version bump), and keep the existing origin checks.

## #446 Admin names in the Vendors module

**Answered on 2026-12-30 ([B6](answers-2026-12-30.md)): waits for #402.** Names come from Firebase once SSO exists; no separate store of internal users. Do not build the proposal below.

**Decision.** The module sends admin ids to the shell; the shell answers from identity-api's `GET /v1/admins/names` and returns only the names asked for. vendor-api stores no names.

**Why.** No new token or network access for the module, and no personal data copied into the vendor database.

**Change:** a request and reply pair in `protocol` (cap the number of ids; validate both ways), `shell/shell/ModuleHost.tsx`, `admin/runtime/runtime.tsx`, and the four `REVIEWER` placeholders in `admin/api/adapters/` (`outbox.ts`, `review.ts`, `summary.ts`, `vendors.ts`). An unknown id shows "a former admin". No answer (module outside the shell, or an older shell) keeps "Reviewer".

**Done when:** a decided review names the admin on the real services (`apps/shazlo-one/e2e`), and the second of two reviewers sees who decided first.

## #447 Admins card

**Answered on 2026-12-30 ([B11](answers-2026-12-30.md)):** confirmed, no card; Entra already lists the admins.

**Decision.** Leave it out. Admins & roles already shows the list. No code. A person ticks it off in #324 and closes #447.

## #443 Copy payload inside Shazlo One

**Answered on 2026-12-30 ([B9](answers-2026-12-30.md)): reversed.** There should be no way to copy API payloads on the screen. Remove the button and the payload view, and take back the clipboard permission (branch `phase-7/443-no-payload-copy`). The proposal below was built in #507 and is being undone.

**Decision.** Let the Vendors module **write** to the clipboard. No reading, and no other module or permission.

**Why.** The button is there and writing is the smallest grant that makes it work. ADR 0001 gives no features today, so this is a deliberate exception.

**Change:** an optional, strictly validated registry field (only value `clipboard-write`) in `protocol/registry.ts`, set for the vendors entry in each registry file; `shell/shell/ModuleHost.tsx` sets `allow` from it (default stays empty).

**Done when:** tests show the vendors frame has `allow="clipboard-write"`, any other frame has `allow=""`, an unknown value is refused, and the button copies in a real browser inside the shell.

## #468 Opening a vendor's website

**Answered on 2026-12-30 ([B8](answers-2026-12-30.md)): no build** until there is a business requirement and a user story.

**Decision.** The module asks the shell to open the address. The shell accepts only an `https:` URL with no user name or password, shows the full address, and opens it (`noopener,noreferrer`) only when the admin confirms. The frame gets no `allow-popups`. An `http:` or unreadable address is shown as selectable text.

**Why.** The address comes from an applicant, so a person should see it before it opens.

**Change:** one new module-to-shell message in `protocol`, the confirm dialog in `shell/shell/`, `ExternalLink` use in `admin/screens/vendors/detail/ApplicationTab.tsx` (a normal link stays when the module runs outside the shell), and remove the skip in `apps/shazlo-one/e2e-devices/buttons.spec.ts`.

**Done when:** from a vendor page inside the shell the site opens after confirming; `javascript:`, `data:` and `http:` messages are dropped by the shell, with tests.

## #473 Two admins changing the same thing

**Answered on 2026-12-30 ([B7](answers-2026-12-30.md)): no build.** Only one person has access to each page, through Entra groups.

**Decision.** Refuse the later save.

- vendor-api `POST /v1/admin/vendors/{vendor_id}/commission/set` takes the agreed rate the screen showed (`seen_agreed_bps`, null when not set) and answers `409 commission_changed` if it differs. Compare under the same lock as the write.
- identity-api `PATCH /v1/admins/{id}` takes `seen_roles` whenever `roles` is sent and answers `409 admin_changed` if they differ.
- Each dialog then reloads, shows the new value (and who, when #446 is built and it is known), and lets the admin decide again.

**Why.** Both are about money or access, and approving a proposal already works this way.

**Change:** `api/api/admin_commission.py` and the commission service, `services/identity-api/identity_api/api/admins.py` and its service, the two dialogs (`admin/screens/vendors/detail/CommissionCard.tsx`, `shell/screens/admins/`), mocks, OpenAPI files. The new fields are required, so update every test and script that calls these routes. Build after #484 (same files).

**Done when:** two-session tests show the second save refused and the first value kept.

## #476 Change an admin's name

**Decision.** #484 keeps the unused routes and says who each is for. The one open question, "Change name", is **yes**: Admins & roles gets it, for super admins, using the existing `display_name` in `PATCH /v1/admins/{id}`.

**Why.** A mistyped name can never be corrected today.

**Change:** `shell/screens/Admins.tsx` and `shell/screens/admins/`, `shell/copy/admins.ts`, mocks. Follow the existing dialogs; show the server's name validation on the field.

**Done when:** a super admin renames an admin and the list shows it; others do not see the action.

## #402 Microsoft single sign-on

**Answered on 2026-12-30 ([B2](answers-2026-12-30.md)).** Sign-in is done by **Firebase Authentication with Microsoft (Entra ID) as the provider**, not by OpenID Connect inside identity-api; roles come from Entra group membership (Azure DevOps work item 4). The design below is replaced; work out the new one from the user story.

**Decision.**
- identity-api does the sign-in (OpenID Connect authorization code flow with PKCE, one Entra tenant, tokens validated fully). It then issues Shazlo's own tokens as today, so no other service changes.
- A configured map from Entra **group object id** to Shazlo role names. An SSO user's roles are the union for their groups, worked out at each sign-in; Admins & roles shows them read only. Roles and what they open stay defined in Shazlo.
- No mapped group: refused, with "You are not authorised. Ask your administrator."
- The first sign-in of a mapped user creates the admin record. Deactivating an admin in Shazlo still refuses them.
- Password sign-in stays until SSO has worked in production, then only for one emergency super admin.

**Human input:** tenant id, app registration and secret (by the Microsoft tenant's administrator), the object id of `shazlo-mgmt`, and **which role it maps to** (do not default it to `super_admin`). Also whether groups arrive in the token or need a Graph call in this tenant.

**Can start meanwhile:** the flow against a fake identity provider in tests, the role map, and the screens' button. Ship it switched off.

**Done when:** the four scenarios in #402 pass, plus a wrong tenant, a replayed or altered token, and a removed group.
