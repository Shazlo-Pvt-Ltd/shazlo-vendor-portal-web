import express from "express";
import cors from "cors";
import helmet from "helmet";
import mongoose from "mongoose";
import { createWaitlistRouter } from "./routes/waitlist.js";
import { createBrandRouter } from "./routes/brand.js";
import { createUploadRouter } from "./routes/upload.js";
import { createAdminRouter } from "./routes/admin.js";
import { parseTrustProxy } from "./lib/trustProxy.js";

// Defence in depth behind the string checks in each handler: Mongoose wraps any query filter
// value that is an object with a "$" key in $eq, so a stray {"$gt": ""} from a request body is
// matched literally (and fails to cast) instead of acting as an operator. Applies to every query
// in the process.
mongoose.set("sanitizeFilter", true);

const BODY_LIMIT = "100kb";
// The catalog upload parses its own, larger body after its rate limiter (routes/upload.js), so
// a client over its budget cannot make the server read 5 MB first. Matched the way Express
// routes: any case, with or without a trailing slash.
const CATALOG_PATH = /^\/api\/upload\/products\/?$/i;

// The admin and catalog-upload routes have no authentication, so they are mounted
// only when LEGACY_ADMIN_ENABLED=true (local development). Leave it unset on deployed services.
export function legacyAdminEnabled(env = process.env) {
  return String(env.LEGACY_ADMIN_ENABLED ?? "").trim().toLowerCase() === "true";
}

// CORS_ORIGIN is a comma-separated list of allowed origins. Unset (undefined) keeps every origin
// allowed. Not null: CodeQL treats a null origin as permissive, even behind the check below.
// Entries are lower-cased (browsers send the origin in lower case; an origin has no path) and lose
// trailing slashes.
function parseCorsOrigins(env) {
  return String(env.CORS_ORIGIN ?? "")
    .split(",")
    .map((origin) => origin.trim().replace(/\/+$/, "").toLowerCase())
    .filter(Boolean);
}

const EXAMPLE = "for example https://shazlo.store,https://www.shazlo.store";

// The cors package compares each entry with the request's Origin header as an exact string, so an
// entry that is not written the way a browser sends an origin never matches anything. Each entry is
// written as the browser would send it (default port dropped, a non-ASCII host in punycode), and an
// entry no browser origin can match stops the server with a message instead of blocking silently:
// "*" (no wildcards), "null" (would let sandboxed frames and file:// pages read every answer), and
// anything other than http(s)://host[:port] with no path, query, fragment or credentials.
function browserOrigin(entry) {
  if (entry === "*" || entry.includes("*")) {
    throw new Error(
      `CORS_ORIGIN contains "${entry}", but wildcards are not supported and would block every origin. List each allowed origin (${EXAMPLE}), or leave CORS_ORIGIN unset to allow every origin.`
    );
  }
  if (entry === "null") {
    throw new Error(
      'CORS_ORIGIN contains "null", which would let sandboxed frames and file:// pages read every answer. List the allowed origins instead.'
    );
  }
  let url;
  try {
    url = new URL(entry);
  } catch {
    url = null;
  }
  if (url && (url.username || url.password)) {
    // Never repeat the entry: it holds a password.
    throw new Error("CORS_ORIGIN has an entry with a user name or password: an origin is only scheme://host[:port].");
  }
  const isOrigin = url && (url.protocol === "https:" || url.protocol === "http:") && url.pathname === "/" && !url.search && !url.hash && !entry.endsWith("?") && !entry.endsWith("#");
  if (!isOrigin) {
    throw new Error(
      `CORS_ORIGIN contains "${entry}", which is not an origin (http(s)://host[:port], with no path, query or fragment), so no browser would ever match it (${EXAMPLE}).`
    );
  }
  return url.origin;
}

export function corsOrigins(env = process.env) {
  const origins = [...new Set(parseCorsOrigins(env).map(browserOrigin))];
  return origins.length ? origins : undefined;
}

// CORS decides only whether a page may read an answer. A multipart upload or a bodiless PUT is a
// "simple" request that a browser sends cross-origin without asking first, so on the legacy admin
// and upload routes (no authentication) any site the developer visits could still make it upload
// images or approve products. Refuse a browser request whose Origin is not listed, as the cors
// package compares it (exactly). A request without an Origin (curl, a server) is not sent on a
// page's behalf and passes.
function listedOriginsOnly(origins) {
  return (req, res, next) => {
    const origin = req.get("origin");
    if (origin === undefined || origins.includes(origin)) return next();
    res.status(403).json({ message: "This origin may not use the legacy admin routes" });
  };
}

// True when CORS_ORIGIN has text but no origin in it (for example "," or " , "), as opposed to unset.
export function corsOriginsEmpty(env = process.env) {
  return String(env.CORS_ORIGIN ?? "").trim() !== "" && parseCorsOrigins(env).length === 0;
}

/**
 * Builds the HTTP application. Keep HTTP composition separate from database connection and
 * process lifecycle: tests use this same application with a disposable local MongoDB instance.
 *
 * @param {object} [options]
 * @param {object} [options.env] where TRUST_PROXY, LEGACY_ADMIN_ENABLED and CORS_ORIGIN are read; defaults to process.env
 * @param {object} [options.rateLimits] per-class `{ windowMs, limit }` overrides (lib/rateLimits.js)
 * @param {boolean|number|string[]} [options.trustProxy] Express `trust proxy`; defaults to env.TRUST_PROXY
 */
export function createApp({
  env = process.env,
  rateLimits,
  trustProxy = parseTrustProxy(env.TRUST_PROXY),
} = {}) {
  const app = express();
  // req.ip, which every rate limiter keys on, depends on this (see lib/trustProxy.js).
  app.set("trust proxy", trustProxy);
  app.disable("x-powered-by");
  // Helmet's defaults suit a JSON API: nosniff, a CSP that lets a response run or load nothing if
  // it is ever opened as a page, no framing, no referrer, HSTS. Its Cross-Origin-Resource-Policy
  // (same-origin) applies only to no-cors loads such as <img> or <script>, never to the CORS
  // fetches the site makes, so it keeps other pages from embedding answers without blocking any.
  app.use(helmet());
  const origins = corsOrigins(env);
  // With CORS_ORIGIN unset every origin may read every answer, and the admin and upload routes
  // have no authentication: any site the developer visits could list the sellers and approve or
  // upload products. Refuse to build that application.
  if (legacyAdminEnabled(env) && !origins) {
    throw new Error(
      "LEGACY_ADMIN_ENABLED=true needs CORS_ORIGIN: the unauthenticated admin and upload routes would answer every website. List the origins you open the admin screens at (for example http://crm.localhost:5173)."
    );
  }
  app.use(cors(origins ? { origin: origins } : undefined));
  // Small bodies everywhere (forms and admin actions), except the catalog upload. JSON only:
  // a urlencoded, multipart or text/plain body is one any website can make a visitor's browser
  // post without a CORS preflight, so CORS_ORIGIN could not keep other sites from filling the
  // public forms. No client sends one (the image upload parses its own multipart body).
  const formJson = express.json({ limit: BODY_LIMIT });
  app.use((req, res, next) => (CATALOG_PATH.test(req.path) ? next() : formJson(req, res, next)));
  app.use("/api/waitlist", createWaitlistRouter({ rateLimits }));
  app.use("/api", createBrandRouter({ rateLimits }));
  if (legacyAdminEnabled(env)) {
    const fromListedOrigin = listedOriginsOnly(origins);
    app.use("/api/upload", fromListedOrigin, createUploadRouter({ rateLimits }));
    app.use("/api/admin", fromListedOrigin, createAdminRouter({ rateLimits }));
  }

  app.get("/api/health", (req, res) => {
    res.status(200).json({
      status: "OK",
      timestamp: new Date().toISOString(),
      uptime: process.uptime(),
    });
  });

  // Express 5 rejects a bare "*" path; a handler with no path runs for every request that reaches it.
  app.use((req, res) => {
    res.status(404).json({ message: "Route not found" });
  });

  // Last: answer errors in JSON and never with a stack trace. Express's own handler prints the
  // stack unless NODE_ENV is "production". Client errors (malformed or oversized bodies) keep
  // their status; anything else is logged and answered with a generic 500.
  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    const status = error.status ?? error.statusCode;
    if (Number.isInteger(status) && status >= 400 && status < 500) {
      return res.status(status).json({ message: error.expose ? error.message : "Bad request" });
    }
    console.error("Unhandled error:", error);
    res.status(500).json({ message: "Internal server error" });
  });

  return app;
}

// server.js runs this one; tests build their own with createApp.
export default createApp();
