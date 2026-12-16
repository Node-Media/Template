import { Hono } from "hono";
import { and, count, eq, or, sql } from "drizzle-orm";
import { getAuth, type AuthEnv } from "../auth/auth";
import { getDb } from "../db/client";
import { pushSubscription } from "../db/schema";
import { isSafePushEndpoint } from "./push";
import { listForUser, countUnread, markRead, markAllRead } from "./store";
import { hasSessionCookie, userAllowed } from "../auth/throttle";

const MAX_PUSH_SUBSCRIPTIONS_PER_USER = 10;

// Mounted at /api/notifications by the CLI's index.ts splice. Bindings is
// just AuthEnv — sending push happens server-side inside
// createNotification(), never from a route, so no VAPID env is needed
// here. push/subscribe + push/unsubscribe are always present (harmless
// in the in-app-only mode; the frontend simply never calls them).
export const notificationRoutes = new Hono<{ Bindings: AuthEnv }>()
  .get("/list", async (c) => {
    if (!hasSessionCookie(c.req.raw.headers)) return c.json({ error: "Unauthorized" }, 401);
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
    if (!hasSessionCookie(c.req.raw.headers)) return c.json({ error: "Unauthorized" }, 401);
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
    if (!hasSessionCookie(c.req.raw.headers)) return c.json({ error: "Unauthorized" }, 401);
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

    if (!(await userAllowed(db, session.user.id, "push-subscribe", { window: 3600, max: 30 }))) {
      return c.json({ error: "Too many requests" }, 429);
    }

    // Cap rows per user so one account can't fan a single notification
    // out into unbounded outbound requests. The count-then-insert runs in
    // a transaction holding a per-user advisory lock, so concurrent
    // requests can't each see "9 of 10" and all insert.
    const userId = session.user.id;
    const result = await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${"push-sub:" + userId}))`);

      const [mine] = await tx
        .select({ id: pushSubscription.id })
        .from(pushSubscription)
        .where(and(eq(pushSubscription.endpoint, body.endpoint!), eq(pushSubscription.userId, userId)))
        .limit(1);
      if (!mine) {
        const [row] = await tx
          .select({ value: count() })
          .from(pushSubscription)
          .where(eq(pushSubscription.userId, userId));
        if ((row?.value ?? 0) >= MAX_PUSH_SUBSCRIPTIONS_PER_USER) return "cap" as const;
      }

      // Keyed on endpoint (UNIQUE). An existing row for the same user is
      // refreshed. A row owned by a DIFFERENT user is only taken over by a
      // caller who also knows its `auth` secret — i.e. the same browser
      // that created the subscription (it moved to another signed-in
      // account). Someone who merely learned the endpoint URL can't claim
      // it.
      const claimed = await tx
        .insert(pushSubscription)
        .values({
          id: crypto.randomUUID(),
          userId,
          endpoint: body.endpoint!,
          p256dh: body.keys!.p256dh!,
          auth: body.keys!.auth!,
        })
        .onConflictDoUpdate({
          target: pushSubscription.endpoint,
          set: { userId, p256dh: body.keys!.p256dh!, auth: body.keys!.auth! },
          setWhere: or(
            eq(pushSubscription.userId, userId),
            eq(pushSubscription.auth, body.keys!.auth!)
          ),
        })
        .returning({ id: pushSubscription.id });
      return claimed.length > 0 ? ("ok" as const) : ("taken" as const);
    });

    if (result === "cap") return c.json({ error: "Too many push subscriptions" }, 429);
    if (result === "taken") return c.json({ error: "Subscription belongs to another account" }, 409);
    return c.json({ ok: true });
  })
  .post("/push/unsubscribe", async (c) => {
    if (!hasSessionCookie(c.req.raw.headers)) return c.json({ error: "Unauthorized" }, 401);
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
