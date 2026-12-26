# app (legacy website)

The consumer landing site, waitlist and the old seller and admin screens: React 19 and Vite, in plain JavaScript. **It is the legacy app**, left untouched until Phase 8 of the [roadmap](../docs/ROADMAP.md); the vendor and admin web apps are being rebuilt under `apps/`. It has its own `package-lock.json` and is not an npm workspace. Its API is the legacy Express service in [`../backend`](../backend/README.md).

## Run it

```bash
npm ci              # in app/
cp .env.example .env
npm run dev         # Vite dev server
npm run build       # production build into dist/
npm run lint
npm test            # the legacy-app Vitest project (run `npm ci` at the repository root first)
```

The code reads three variables from `.env`, all at build time (`VITE_PORTAL_URL` and `VITE_ADMIN_API_URL` are below). `VITE_API_URL` is the host of the waitlist and registration backend, for example `http://localhost:5000`. Set it to the host only: `src/config/apiBase.js` builds the waitlist and brand-registration URLs from it (`apiUrl("/api/waitlist/add")`) and joins them with exactly one slash. It drops trailing slashes, surrounding spaces and a trailing `/api` (an older value ended in `/api`), so the URLs never become `//api` or `/api/api`. Unset, it falls back to the hosted waitlist service (`https://shazlo-waitlist-gtge.onrender.com`). Vite reads it at build time, so a change on the hosting side only takes effect on the next build. `src/services/api.js` appends `/api` for its Axios client (only a health check is left on it). The recommendation feed calls `https://api.shazlo.store`. `VITE_APP_NAME` and `VITE_APP_VERSION` in `.env.example` are not read.

Sellers sign up and sign in in the [Vendor Portal](../apps/vendor-portal/README.md). The `seller.*` subdomain is one page with a link to it: `VITE_PORTAL_URL` (an `https` address), or `https://vendors.shazlo.store`. The `crm.*` subdomain has no push-notification form, because there is no service to send through; `crm./admin` is the old approval screen. That screen (and the old catalog upload code, which no page shows any more) calls `VITE_ADMIN_API_URL`, the host of a backend started with `LEGACY_ADMIN_ENABLED=true` on your own machine. It has no default, and that backend has no sign-in, so the screen exists on the dev server only: a production build leaves it out and sends nothing. No clear-text or private-network address belongs in `src/` (`test/no-insecure-address.test.js`).

See [the test strategy](../docs/testing.md) for what the tests cover. `vercel.json` holds the hosting rewrite and the security headers Vercel adds to every response (`X-Content-Type-Options`, `Referrer-Policy`, `X-Frame-Options: DENY` and a `Permissions-Policy` that turns off the camera, microphone, location, payment and USB features the site does not use).

Its `Content-Security-Policy` names every host the public pages load from: the Google tag and the addresses it reports to, Google Fonts, the vendor form's Google Forms frame, `https://api.shazlo.store` and the waitlist service. Vercel Analytics comes from the site's own address. Images may come from any `https` address, because the feed's cards show the brands' own pictures; so the policy narrows where a script could send data, and does not rule it out. It allows no inline script, so the Google tag's set-up is `public/google-tag.js`; styles may be inline, because MUI writes them that way. When a page starts to load something from a new host, add that host and check every page of a production build with the header on. `vercel.json` cannot follow `VITE_API_URL`: a build on Vercel stops if `connect-src` does not have that host (`vite.config.js`), because both public forms would fail. Vercel's toolbar does not load on preview deployments, because its host is not in the policy.
