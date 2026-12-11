// Where seller sign-up lives now: the Vendor Portal (apps/vendor-portal, served by vendor-api).
// VITE_VENDOR_PORTAL_URL is its public address, e.g. https://seller.shazlo.store. The repository
// documents no confirmed production address, so none is hard-coded: with the variable unset (or
// not an http(s) address) the pages say sign-up has moved but link nowhere. A plain http address
// is accepted only for localhost, so a link never sends a seller to clear text on a real host.
export function vendorPortalUrl() {
  const raw = String(import.meta.env.VITE_VENDOR_PORTAL_URL ?? "").trim();
  if (!raw) return null;
  try {
    const url = new URL(raw);
    const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
    if (url.protocol === "https:" || (url.protocol === "http:" && local)) return url.href;
  } catch {
    // Not a URL: treated as unset.
  }
  return null;
}
