# Architecture Decision Records

One file per decision, named `NNNN-short-title.md`. Copy [0000-template.md](0000-template.md).

| ADR | Title | Status |
|---|---|---|
| [0001](0001-iframe-postmessage-protocol.md) | Iframe postMessage protocol between Shazlo-One and module UIs | proposed |
| [0003](0003-central-app-publishing-contract.md) | Central-app publishing contract | proposed |
| [0009](0009-auth-model.md) | Auth model: RS256 JWTs, JWKS and roles | accepted |
| [0010](0010-shared-security-package.md) | Share the security plumbing between identity-api and vendor-api; copy the glue | proposed |
| [0011](0011-vendor-portal-and-vendors-module-as-microservices.md) | The Vendor Portal and Shazlo One's Vendors module as two microservices over one vendor database | proposed |
| [0012](0012-shared-supabase-products-and-orders-tables.md) | Shared Supabase Postgres tables for products and orders, until a products service exists | accepted for the direction (2026-12-30); schemas, project, credentials and cut-over not defined |

Every `proposed` decision above is already built: ADR 0003 was never confirmed by the central-app team (issue #179; vendor-api and `central-stub` implement it), and ADR 0012 replaces it for products and orders once the shared tables are live; ADR 0010 is implemented in `packages/py-security`; ADR 0001 (iframe protocol) is implemented by the Shazlo One shell (`apps/shazlo-one`), the Vendors module (`apps/vendor-admin`) and `packages/shell-protocol` (Phases 6 and 7, landed by #301); ADR 0011 is implemented by vendor-api's seller and admin apps and the shell's registry, manifest and summary. None of 0001, 0010 or 0011 has been marked accepted yet.

The earlier architecture ADRs (written 2026-10-19 and 2026-10-20, in the format of the design documents; see the [design docs index](../README.md)):

| ADR | Title | Status |
|---|---|---|
| [0001](0001-modular-monolith.md) | Modular monolith with service and selector layers | accepted, amended by 0007 |
| [0002](0002-api-style.md) | API style: GraphQL for the app, REST for the rest | proposed |
| [0003](0003-pgvector-over-pinecone.md) | pgvector in Postgres instead of Pinecone | accepted |
| [0004](0004-authentication.md) | Own JWT authentication with guest accounts | accepted as the target; partly superseded by 0009 |
| [0005](0005-images-and-cdn.md) | Images and CDN | accepted for the MVP |
| [0006](0006-manual-order-flow-before-online-payments.md) | Order requests with manual settlement before online payments | accepted for the MVP, amended |
| [0007](0007-core-and-vendor-admin-services.md) | Two services: Core (Django) and Vendor-admin (FastAPI) | accepted (direction), amended by 0008 |
| [0008](0008-commerce-in-core.md) | Commerce lives in Core; the vendor-admin service is the seller back-office | accepted |

Numbers 0001 and 0003 are used twice (the Phase 0 ADRs and the earlier architecture ADRs). That clash is known and left for a separate cleanup. Until then, cite an ADR by its file name (for example [0009-auth-model.md](0009-auth-model.md)), not by its number alone.
