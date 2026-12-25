// Load .env before app.js is evaluated: it builds the application when the module loads, reading
// TRUST_PROXY, LEGACY_ADMIN_ENABLED and CORS_ORIGIN, and refuses to with the legacy admin routes on
// where the service is deployed.
import "dotenv/config";
import mongoose from "mongoose";
import app, { legacyAdminEnabled, corsOrigins, corsOriginsEmpty, isDeployed } from "./app.js";

const PORT = process.env.PORT || 5000;

// Render sets RENDER on its services. Behind its proxy, an unset TRUST_PROXY would make every
// visitor share the proxy's address and so one rate-limit budget, which locks the whole site out
// of the waitlist after a few dozen sign-ups. Refuse to start instead (see README.md, "Rate
// limits"); set TRUST_PROXY=false to run without trusting any proxy on purpose.
if (process.env.RENDER && !process.env.TRUST_PROXY) {
  console.error(
    "TRUST_PROXY is not set: rate limits would treat every visitor behind Render's proxy as one. Set it (see backend/README.md, \"Rate limits\")."
  );
  process.exit(1);
}

// Unset, CORS_ORIGIN lets every website post its visitors' browsers to the public forms, each with
// its own rate-limit budget, and read the answers. That suits local development only.
if (isDeployed() && !corsOrigins()) {
  console.error(
    `CORS_ORIGIN ${corsOriginsEmpty() ? "lists no origins" : "is not set"}: a deployed service would answer every website. List each origin the site is served from (for example https://shazlo.store,https://www.shazlo.store).`
  );
  process.exit(1);
}

// MongoDB connection
mongoose
  .connect(process.env.MONGODB_URI)
  .then(() => {
    console.log("Connected to MongoDB");
    if (legacyAdminEnabled()) console.warn("LEGACY_ADMIN_ENABLED is on: unauthenticated /api/admin and /api/upload are mounted.");
    if (!corsOrigins()) {
      console.warn(
        corsOriginsEmpty()
          ? "CORS_ORIGIN is set but lists no origins: every origin is allowed."
          : "CORS_ORIGIN is not set: every origin is allowed."
      );
    }
    const started = () => console.log(`Server running on port ${PORT}`);
    // The unauthenticated routes are for this machine: do not listen on the network with them on.
    if (legacyAdminEnabled()) app.listen(PORT, "127.0.0.1", started);
    else app.listen(PORT, started);
  })
  .catch((error) => {
    console.error("MongoDB connection error:", error);
    process.exit(1);
  });

// Graceful shutdown
process.on("SIGINT", async () => {
  console.log("Shutting down gracefully...");
  await mongoose.connection.close();
  process.exit(0);
});

export default app;
