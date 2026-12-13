import { Hono } from "hono";
import { cors } from "hono/cors";
import { getAuth, type AuthEnv } from "./auth/auth";
import { resolveActiveOrganization } from "./auth/org-middleware";
import { getDb } from "./db/client";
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
  .on(["POST", "GET"], "/api/auth/*", (c) => {
    const auth = getAuth(c.env, getDb(c.env));
    return auth.handler(c.req.raw);
  })
  .get("/api/health", (c) => c.json({ ok: true }))
  .get("/api/me", async (c) => {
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
