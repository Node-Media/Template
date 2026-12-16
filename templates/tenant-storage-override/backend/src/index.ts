import { Hono } from "hono";
import { cors } from "hono/cors";
import { secureHeaders } from "hono/secure-headers";
import { getAuth, type AuthEnv } from "./auth/auth";
import { resolveActiveOrganization } from "./auth/org-middleware";
import { getDb } from "./db/client";
import { closeDbAfterRequest } from "./db/client";
import { apiRateLimit, hasSessionCookie } from "./auth/throttle";
import { filesRoutes } from "./storage/routes";
import { orgFilesRoutes } from "./storage/org-routes";
import type { StorageEnv } from "./storage/client";

type Bindings = AuthEnv & StorageEnv;

const app = new Hono<{ Bindings: Bindings }>()
  .use(
    "*",
    cors({
      origin: (origin, c) => c.env.FRONTEND_URL,
      credentials: true,
    })
  )
  // Defense in depth for the cookie-authenticated API: baseline security
  // headers, and reject state-changing requests whose Origin is present
  // but isn't our frontend (SameSite=Lax alone doesn't stop same-site
  // sibling subdomains). Requests with no Origin (curl, server-to-server
  // webhooks) pass through; /api/payments/webhook is signature-verified.
  // End every Postgres client the request opened (see db/client.ts).
  .use("*", closeDbAfterRequest())
  // Coarse per-IP flood limit. Webhook callers are provider IPs and are
  // authenticated by signature instead.
  .use("/api/*", apiRateLimit({ window: 60, max: 120, exempt: ["/api/payments/webhook"] }))
  .use("/api/*", secureHeaders({ crossOriginResourcePolicy: false }))
  .use("/api/*", async (c, next) => {
    const method = c.req.method;
    if (method === "GET" || method === "HEAD" || method === "OPTIONS") return next();
    if (c.req.path === "/api/payments/webhook") return next();
    const origin = c.req.header("origin");
    if (origin && origin !== new URL(c.env.FRONTEND_URL).origin) {
      return c.json({ error: "Forbidden origin" }, 403);
    }
    return next();
  })
  .on(["POST", "GET"], "/api/auth/*", (c) => {
    const auth = getAuth(c.env, getDb(c.env));
    return auth.handler(c.req.raw);
  })
  .get("/api/health", (c) => c.json({ ok: true }))
  .get("/api/me", async (c) => {
    if (!hasSessionCookie(c.req.raw.headers)) return c.json({ user: null }, 200);
    const auth = getAuth(c.env, getDb(c.env));
    const session = await auth.api.getSession({ headers: c.req.raw.headers });
    if (!session) {
      return c.json({ user: null }, 200);
    }
    return c.json({ user: session.user });
  })
  .get("/api/org/current", async (c) => {
    // One connection for the whole request: getSession() and the org
    // lookup share the same `db` instead of each opening its own
    // Postgres connection (see the comment on getAuth() in auth.ts).
    if (!hasSessionCookie(c.req.raw.headers)) return c.json({ organization: null });
    const db = getDb(c.env);
    const auth = getAuth(c.env, db);
    const session = await auth.api.getSession({ headers: c.req.raw.headers });
    if (!session) {
      return c.json({ organization: null });
    }
    const organization = await resolveActiveOrganization(
      db,
      session.user.id,
      session.session.activeOrganizationId
    );
    return c.json({ organization });
  })
  .route("/api/files", filesRoutes)
  .route("/api/files", orgFilesRoutes);

export default app;

// Zero runtime cost — frontend imports this type only, never the
// runtime code, to build a typed Hono RPC client (see spec section 4,
// "Type drift between backend and frontend").
export type AppType = typeof app;
