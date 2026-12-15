import { and, count, desc, eq, isNull } from "drizzle-orm";
import type { Db } from "../db/client";
import { notification, pushSubscription } from "../db/schema";
import { sendWebPush, type VapidEnv } from "./push";

export type NotificationEnv = VapidEnv;

export type CreateNotificationArgs = {
  userId: string;
  // Free-form dotted string, e.g. "payment.succeeded", "invite.accepted".
  // The bell doesn't interpret it — it's for your own filtering / links.
  type: string;
  title: string;
  body?: string | null;
  data?: Record<string, unknown> | null;
};

const LIST_LIMIT = 30;

// The one function other modules / your own routes call. Writes the row,
// then (best-effort, only when VAPID_* are configured — i.e. the project
// was scaffolded with the "browser push" mode) fires a payloadless web
// push to each of the user's registered browsers. Never throws: a push
// failure must not roll back the notification.
export async function createNotification(
  db: Db,
  env: NotificationEnv,
  args: CreateNotificationArgs
): Promise<void> {
  await db.insert(notification).values({
    id: crypto.randomUUID(),
    userId: args.userId,
    type: args.type,
    title: args.title,
    body: args.body ?? null,
    data: args.data ? JSON.stringify(args.data) : null,
  });

  if (env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY && env.VAPID_SUBJECT) {
    try {
      const subs = await db
        .select()
        .from(pushSubscription)
        .where(eq(pushSubscription.userId, args.userId))
        .limit(10);
      await Promise.allSettled(subs.map((s) => sendWebPush(db, env, s)));
    } catch (err) {
      console.error(`[notifications] push fan-out failed: ${String(err)}`);
    }
  }
}

export async function listForUser(db: Db, userId: string) {
  const rows = await db
    .select()
    .from(notification)
    .where(eq(notification.userId, userId))
    .orderBy(desc(notification.createdAt))
    .limit(LIST_LIMIT);
  return rows.map((r) => ({
    id: r.id,
    type: r.type,
    title: r.title,
    body: r.body,
    data: r.data ? safeParse(r.data) : null,
    read: r.readAt !== null,
    // epoch ms — keeps the Hono RPC response type a plain number.
    createdAt: r.createdAt.getTime(),
  }));
}

export async function countUnread(db: Db, userId: string): Promise<number> {
  const [row] = await db
    .select({ value: count() })
    .from(notification)
    .where(and(eq(notification.userId, userId), isNull(notification.readAt)));
  return row?.value ?? 0;
}

export async function markRead(db: Db, userId: string, id: string): Promise<void> {
  await db
    .update(notification)
    .set({ readAt: new Date() })
    .where(
      and(
        eq(notification.id, id),
        eq(notification.userId, userId),
        isNull(notification.readAt)
      )
    );
}

export async function markAllRead(db: Db, userId: string): Promise<void> {
  await db
    .update(notification)
    .set({ readAt: new Date() })
    .where(and(eq(notification.userId, userId), isNull(notification.readAt)));
}

function safeParse(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}
