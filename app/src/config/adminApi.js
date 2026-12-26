// The old admin and seller screens call the Express backend's /api/admin and /api/upload routes,
// which have no sign-in (LEGACY_ADMIN_ENABLED, for local use). So there is no default, and a
// production build sends nothing whatever VITE_ADMIN_API_URL says.
export function adminApiUrl(path) {
  if (!import.meta.env.DEV) throw new Error("The legacy admin screens work on a dev server only.");
  const base = String(import.meta.env.VITE_ADMIN_API_URL ?? "").trim().replace(/\/+$/, "");
  if (!base) throw new Error("Set VITE_ADMIN_API_URL to use the legacy admin screens.");
  return `${base}/${String(path).replace(/^\/+/, "")}`;
}
