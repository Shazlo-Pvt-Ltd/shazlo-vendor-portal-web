// Where sellers sign up and sign in. VITE_PORTAL_URL changes it (a staging portal, say); only an
// https address without a user name in it is taken, anything else means the live portal.
const DEFAULT_PORTAL_URL = "https://vendors.shazlo.store";

export function portalUrl() {
  const value = String(import.meta.env.VITE_PORTAL_URL ?? "").trim();
  // The pattern, not only URL(): that reads "https:portal.example" as a full address.
  if (!/^https:\/\//i.test(value)) return DEFAULT_PORTAL_URL;
  try {
    const { username, password } = new URL(value);
    return username || password ? DEFAULT_PORTAL_URL : value;
  } catch {
    return DEFAULT_PORTAL_URL;
  }
}
