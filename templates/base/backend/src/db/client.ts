import { AsyncLocalStorage } from "node:async_hooks";
import { createMiddleware } from "hono/factory";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "./schema";

export type DbEnv = {
  DATABASE_URL: string;
  // Optional: only present if a [[hyperdrive]] binding is configured
  // in wrangler.toml. See the comment below for why this matters.
  HYPERDRIVE?: { connectionString: string };
};

// Bug 1 fix: Cloudflare Workers isolate requests. A module-scope
// postgres.js client gets reused across requests and throws
// "Cannot perform I/O on behalf of a different request". Never
// instantiate the client at module scope — always inside getDb(),
// called fresh per request.
//
// Prefer env.HYPERDRIVE.connectionString over env.DATABASE_URL
// directly. Without Hyperdrive, every request pays a full fresh
// TCP+TLS+Postgres-auth handshake straight to the database from
// inside the Worker — against a serverless Postgres like Neon or
// Supabase, that connection setup (not query time) dominates latency,
// and on some network paths a single dropped packet during the TLS
// handshake (PMTUD blackholing the ServerHello/certificate response)
// can stall a request for several seconds via TCP retry backoff —
// measured directly: ~5-16s per request without Hyperdrive, ~250-700ms
// with it, same database, same query. Hyperdrive keeps a pool of
// already-open connections at Cloudflare's edge (and, via
// `localConnectionString` in wrangler.toml, a local proxy in
// `wrangler dev` too) so the Worker connects to that pool instead of
// re-paying handshake cost on every request. Falls back to
// DATABASE_URL directly if Hyperdrive isn't configured yet, but don't
// ship to production without it — see wrangler.toml for setup.
export function getDb(env: DbEnv) {
  const connectionString = env.HYPERDRIVE?.connectionString ?? env.DATABASE_URL;
  const client = postgres(connectionString, {
    max: 1,
    prepare: false,
    fetch_types: false,
  });
  // Track it so closeDbAfterRequest() can end it once the response is on
  // its way (no-op outside a request, e.g. scripts).
  requestClients.getStore()?.push(client);
  return drizzle(client, { schema });
}

// Per-request registry of the postgres.js clients getDb() opened. This is
// request-scoped (AsyncLocalStorage), NOT a module-scope client cache, so
// it doesn't reintroduce Bug 1. Without it every request leaves a client
// open until the isolate is evicted.
const requestClients = new AsyncLocalStorage<{ end: () => Promise<void> }[]>();

// Mount first in the Hono chain. Ends every client opened during the
// request via waitUntil() so closing never delays the response.
export function closeDbAfterRequest() {
  return createMiddleware(async (c, next) => {
    const clients: { end: () => Promise<void> }[] = [];
    await requestClients.run(clients, async () => {
      try {
        await next();
      } finally {
        const closing = Promise.allSettled(clients.map((cl) => cl.end()));
        try {
          c.executionCtx.waitUntil(closing);
        } catch {
          // No ExecutionContext (e.g. app.request() in tests) — just let it run.
        }
      }
    });
  });
}

export type Db = ReturnType<typeof getDb>;
