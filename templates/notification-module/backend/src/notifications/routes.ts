import { Hono } from "hono";
import { and, count, eq } from "drizzle-orm";
import { getAuth, type AuthEnv } from "../auth/auth";
import { getDb } from "../db/client";
import { pushSubscription } from "../db/schema";
import { isSafePushEndpoint } from "./push";
import { listForUser, countUnread, markRead, markAllRead } from "./store";

const MAX_PUSH_SUBSCRIPTIONS_PER_USER = 10;

// Mounted at /api/notifications by the CLI's index.ts splice. Bindings is
// just AuthEnv — sending push happens server-side inside
// createNotification(), never from a route, so no VAPID env is needed
// here. push/subscribe + push/unsubscribe are always present (harmless
// in the in-app-only mode; the frontend simply never calls them).
export const notificationRoutes = new Hono<{ Bindings: AuthEnv }>()
  .get("/list", async (c) => {
    const db = getDb(c.env);
    const auth = getAuth(c.env, db);
    const session = await auth.api.getSession({ headers: c.req.raw.headers });
    if (!session) return c.json({ error: "Unauthorized" }, 401);
    const [items, unread] = await Promise.all([
      listForUser(db, session.user.id),
      countUnread(db, session.user.id),
    ]);
    return c.json({ items, unread });
  })
  .post("/read", async (c) => {
    const db = getDb(c.env);
    const auth = getAuth(c.env, db);
    const session = await auth.api.getSession({ headers: c.req.raw.headers });
    if (!session) return c.json({ error: "Unauthorized" }, 401);

    const body = await c.req.json<{ id?: string; all?: boolean }>().catch(() => null);
    if (body?.all) {
      await markAllRead(db, session.user.id);
    } else if (body?.id) {
      await markRead(db, session.user.id, body.id);
    } else {
      return c.json({ error: "id or all is required" }, 400);
    }
    return c.json({ ok: true });
  })
  .post("/push/subscribe", async (c) => {
    const db = getDb(c.env);
    const auth = getAuth(c.env, db);
    const session = await auth.api.getSession({ headers: c.req.raw.headers });
    if (!session) return c.json({ error: "Unauthorized" }, 401);

    const body = await c.req
      .json<{ endpoint?: string; keys?: { p256dh?: string; auth?: string } }>()
      .catch(() => null);
    if (!body?.endpoint || !body.keys?.p256dh || !body.keys?.auth) {
      return c.json({ error: "endpoint and keys (p256dh, auth) are required" }, 400);
    }

    if (!isSafePushEndpoint(body.endpoint)) {
      return c.json({ error: "endpoint must be a public https push-service URL" }, 400);
    }
    if (body.keys.p256dh.length > 256 || body.keys.auth.length > 256) {
      return c.json({ error: "invalid keys" }, 400);
    }

    // Cap rows per user so one account can't fan a single notification
    // out into unbounded outbound requests. Re-subscribing an endpoint
    // the user already owns doesn't count against the cap.
    const [existing] = await db
      .select({ id: pushSubscription.id })
      .from(pushSubscription)
      .where(
        and(
          eq(pushSubscription.endpoint, body.endpoint),
          eq(pushSubscription.userId, session.user.id)
        )
      )
      .limit(1);
    if (!existing) {
      const [row] = await db
        .select({ value: count() })
        .from(pushSubscription)
        .where(eq(pushSubscription.userId, session.user.id));
      if ((row?.value ?? 0) >= MAX_PUSH_SUBSCRIPTIONS_PER_USER) {
        return c.json({ error: "Too many push subscriptions" }, 429);
      }
    }

    // Keyed on endpoint (UNIQUE): re-subscribing the same browser, or a
    // subscription that moved to a different signed-in user, converges.
    await db
      .insert(pushSubscription)
      .values({
        id: crypto.randomUUID(),
        userId: session.user.id,
        endpoint: body.endpoint,
        p256dh: body.keys.p256dh,
        auth: body.keys.auth,
      })
      .onConflictDoUpdate({
        target: pushSubscription.endpoint,
        set: { userId: session.user.id, p256dh: body.keys.p256dh, auth: body.keys.auth },
      });
    return c.json({ ok: true });
  })
  .post("/push/unsubscribe", async (c) => {
    const db = getDb(c.env);
    const auth = getAuth(c.env, db);
    const session = await auth.api.getSession({ headers: c.req.raw.headers });
    if (!session) return c.json({ error: "Unauthorized" }, 401);

    const body = await c.req.json<{ endpoint?: string }>().catch(() => null);
    if (!body?.endpoint) return c.json({ error: "endpoint is required" }, 400);
    // Scope to the caller — an endpoint URL shouldn't let one user remove
    // another's subscription.
    await db
      .delete(pushSubscription)
      .where(
        and(
          eq(pushSubscription.endpoint, body.endpoint),
          eq(pushSubscription.userId, session.user.id)
        )
      );
    return c.json({ ok: true });
  });
