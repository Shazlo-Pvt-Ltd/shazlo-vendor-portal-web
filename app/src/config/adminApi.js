// The old admin and seller screens call the Express backend's /api/admin and /api/upload routes,
// which have no sign-in (LEGACY_ADMIN_ENABLED, for local use). So there is no default: a build
// without VITE_ADMIN_API_URL sends nothing. A production build takes an https address only.
export function adminApiUrl(path) {
  const base = String(import.meta.env.VITE_ADMIN_API_URL ?? "").trim().replace(/\/+$/, "");
  if (!base || !(import.meta.env.DEV || /^https:\/\//i.test(base))) {
    throw new Error("Set VITE_ADMIN_API_URL to use the legacy admin screens.");
  }
  return `${base}/${String(path).replace(/^\/+/, "")}`;
}
