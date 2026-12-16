import { createMiddleware } from "hono/factory";
import { lt, sql } from "drizzle-orm";
import type { Db } from "../db/client";
import { authThrottle } from "../db/schema";

// Atomic fixed-window counter in Postgres. One INSERT ... ON CONFLICT DO
// UPDATE ... RETURNING statement both rolls the window over and
// increments, so N concurrent callers get N distinct counts — unlike the
// KV limiter (rate-limit-storage.ts), whose get-then-put can be raced and
// lags between Cloudflare locations. Use this for anything where
// "slightly over the limit" is a security problem (OTP sends/attempts,
// per-user expensive routes); KV stays fine for coarse per-IP throttling.
export async function consumeThrottle(
  db: Db,
  key: string,
  rule: { window: number; max: number }
): Promise<{ allowed: boolean; retryAfter: number | null }> {
  const now = Date.now();
  const windowMs = rule.window * 1000;
  const cutoff = now - windowMs;

  const rows = (await db.execute(sql`
    INSERT INTO auth_throttle (key, count, window_start)
    VALUES (${key}, 1, ${now}::bigint)
    ON CONFLICT (key) DO UPDATE SET
      count = CASE WHEN auth_throttle.window_start <= ${cutoff}::bigint
                   THEN 1 ELSE auth_throttle.count + 1 END,
      window_start = CASE WHEN auth_throttle.window_start <= ${cutoff}::bigint
                          THEN ${now}::bigint ELSE auth_throttle.window_start END
    RETURNING count, window_start
  `)) as unknown as { count: number | string; window_start: number | string }[];

  const row = rows[0];
  const count = Number(row?.count ?? 1);
  const windowStart = Number(row?.window_start ?? now);

  // Opportunistic cleanup of long-dead keys (~1% of calls) so the table
  // doesn't grow forever.
  if (Math.random() < 0.01) {
    await db
      .delete(authThrottle)
      .where(lt(authThrottle.windowStart, now - 24 * 60 * 60 * 1000))
      .catch(() => {});
  }

  if (count <= rule.max) return { allowed: true, retryAfter: null };
  return { allowed: false, retryAfter: Math.max(Math.ceil((windowStart + windowMs - now) / 1000), 1) };
}

// Per-user limit for expensive or abusable authenticated routes (uploads,
// provider API calls). Atomic, so parallel requests can't exceed it.
// Returns false when the caller is over the limit.
export async function userAllowed(
  db: Db,
  userId: string,
  bucket: string,
  rule: { window: number; max: number }
): Promise<boolean> {
  return (await consumeThrottle(db, `user|${bucket}|${userId}`, rule)).allowed;
}

// Better Auth names its session cookie "<prefix>.session_token", with a
// "__Secure-" prefix when secure cookies are on. A request with no such
// cookie cannot have a session, so route handlers use this to answer 401
// BEFORE opening a Postgres connection — unauthenticated callers then
// can't make the Worker do database work at all.
export function hasSessionCookie(headers: Headers): boolean {
  const cookie = headers.get("cookie");
  return !!cookie && /(?:^|;\s*)(?:__Secure-)?[\w.-]*session_token=/.test(cookie);
}

// Coarse per-IP limiter for every /api request (KV, best-effort — see
// rate-limit-storage.ts). Dampens request floods, including ones that
// carry a fake session cookie and so get past hasSessionCookie().
// Providers' webhook IPs are exempt (their routes verify signatures).
export function apiRateLimit(opts: { window: number; max: number; exempt?: string[] }) {
  return createMiddleware<{ Bindings: { RATE_LIMIT_KV: KVNamespace } }>(async (c, next) => {
    if (opts.exempt?.includes(c.req.path)) return next();
    const ip = c.req.header("cf-connecting-ip");
    // No client IP (local dev) — nothing meaningful to key on.
    if (!ip) return next();
    const kv = c.env.RATE_LIMIT_KV;
    const key = `api|${ip}`;
    const now = Date.now();
    let entry: { count: number; resetAt: number } | null = null;
    try {
      const raw = await kv.get(key);
      if (raw) entry = JSON.parse(raw);
    } catch {
      entry = null;
    }
    if (!entry || now >= entry.resetAt) entry = { count: 0, resetAt: now + opts.window * 1000 };
    if (entry.count >= opts.max) {
      c.header("Retry-After", String(Math.max(Math.ceil((entry.resetAt - now) / 1000), 1)));
      return c.json({ error: "Too many requests" }, 429);
    }
    entry.count += 1;
    await kv.put(key, JSON.stringify(entry), {
      // KV minimum TTL is 60s.
      expirationTtl: Math.max(Math.ceil((entry.resetAt - now) / 1000), 60),
    });
    return next();
  });
}
