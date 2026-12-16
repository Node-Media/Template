# AGENT_RULES.md — instructions for AI agents working inside {{PROJECT_NAME}}

This file governs how an AI agent should work inside this generated
project. It is separate from any `AGENTS.md` used to build the
`create-node-media-app` CLI itself — that file has a different audience.

## Stack (fixed — do not substitute)

| Layer | Choice |
|---|---|
| Package manager | Bun |
| Backend runtime | Cloudflare Workers (`wrangler`) |
| Backend framework | Hono |
| Frontend build | Vite |
| Frontend framework | React |
| Frontend routing/data | TanStack Router + TanStack Query |
| ORM | Drizzle ORM |
| Database | Neon or Supabase Postgres |
| DB driver | `postgres` (postgres.js) |
| Auth | Better Auth — {{AUTH_METHODS}} |
| Session strategy | HTTP-only cookies, backend-only |

Don't swap ORM/auth library "for simplicity" — these are fixed choices
across all Node Media projects.

## Known bugs — already fixed in this template, don't reintroduce

### Bug 1 — postgres.js module-level client in Cloudflare Workers
**Symptom:** `Cannot perform I/O on behalf of a different request`
**Cause:** Workers isolate requests; a module-scope postgres.js client
gets reused across requests.
**Fix:** `backend/src/db/client.ts` exports a `getDb(env)` function that
instantiates the client inside the call, never at module scope, with
`{ max: 1, prepare: false, fetch_types: false }`.

### Every DB-touching request takes 5-16 seconds without Hyperdrive
**Symptom:** any route that queries Postgres is dramatically slower
than `/api/health` — seconds instead of milliseconds — and the slowness
is inconsistent (sometimes fast, mostly slow), not a steady constant.
**Cause:** `getDb()`'s per-request client (Bug 1's fix, required —
don't "solve" this by caching the client at module scope instead) means
every request pays a fresh TCP+TLS+Postgres-auth handshake straight to
the database from inside the Worker. Measured directly building this
template: on some network paths, a single dropped packet during the
TLS handshake (Path MTU Discovery blackholing the server's
Certificate/ServerHello response, which is a large packet vs. the tiny
ClientHello) stalls the handshake through TCP retransmission backoff —
reproduces identically in plain Node/Bun with zero Workers involvement,
so it's a property of the network path to the database, not the
Workers runtime.
**Fix:** `getDb(env)` prefers `env.HYPERDRIVE.connectionString` over
`env.DATABASE_URL` (see `backend/src/db/client.ts`). Hyperdrive keeps a
pool of already-open connections at Cloudflare's edge, and — via the
`localConnectionString` set in `wrangler.toml` — runs an equivalent
local proxy under `wrangler dev` too, so the expensive handshake is
paid once per pooled connection instead of once per request. Verified
by A/B on the same database, same query: ~5-16s per request without
Hyperdrive, ~250-700ms with it.
**Encoding requirement:** create a real Hyperdrive config
(`wrangler hyperdrive create <name> --connection-string="<DATABASE_URL>"`)
and put the real `id` + `localConnectionString` in `wrangler.toml`
before relying on this template for anything beyond a first smoke
test — the placeholder id ships broken on purpose so it's obvious
setup isn't finished, not silently degraded to raw-connection speed.

### Bug 2 — org switch doesn't stick (multi-tenant projects only)
**Symptom:** org switch appears to succeed client-side but the session
still reflects the old org on the next request — most confusingly,
often after having appeared to work for a previous switch.
**Cause (the wrong fix, don't do this):** writing
`session.activeOrganizationId` directly to Postgres with Drizzle. While
sessions were kept in KV (`secondaryStorage`) this was silently a no-op:
Better Auth read the session from KV first, so the raw DB write was
invisible. Sessions now live in Postgres, so the write would take
effect, but it still bypasses Better Auth's `updateSession()` and cookie
handling — don't do it.
**Fix:** always switch orgs through Better Auth's own
`organization.setActive({ organizationId })` client call (see
`frontend/src/routes/index.tsx`), never a custom backend write — it
goes through Better Auth's `updateSession()`, which correctly updates
whichever store is authoritative. Two things still have to be true or
the fix only looks like it works: (1) `session.cookieCache` must be
**off** in `backend/src/auth/auth.ts` (tenant mode) — with it on,
`getSession()` can keep serving a cached cookie payload decoupled from
the session store for up to its `maxAge`; (2) the client must call
`window.location.reload()` after switching, not client-side router
navigation (reads the stale in-memory session) and not
`location.href = location.href` (a no-op in some browsers, Firefox
included, when the URL string doesn't actually change — this one is
easy to ship and only fails intermittently, since it works fine
whenever the URL happens to differ, e.g. right after an OAuth
redirect).

### Type drift between backend and frontend
**Symptom:** frontend calls an API route expecting a response shape
that no longer matches what the backend actually returns.
**Cause:** flat `backend/` + `frontend/` structure has no shared types
layer, and raw `fetch()` calls to API routes are untyped by nature.
**Fix:** Hono RPC mode. Backend exports `AppType`; frontend's
`frontend/src/lib/api-client.ts` imports that type only and calls
through the typed client (`hc<AppType>(...)`).

<!-- @auth:google:start -->
### Better Auth social sign-in redirects to the backend, not the frontend
**Symptom:** after a successful Google OAuth round trip, the browser
ends up on the backend origin (e.g. `localhost:8787/`, a 404) instead
of back on the frontend.
**Cause:** `signIn.social()` without an explicit `callbackURL` resolves
the post-callback redirect relative to the backend's `baseURL`, not the
page that initiated sign-in.
**Fix:** always pass `callbackURL: window.location.origin` (or a
specific frontend path) to `signIn.social()` — see
`frontend/src/components/SignIn.tsx`.

<!-- @auth:google:end -->
### Better Auth rate limiting needs KV, not the in-memory default
**Symptom:** none visible in `wrangler dev` (looks like it works) —
in production, brute-force/credential-stuffing attempts against
`/api/auth/*` aren't actually throttled.
**Cause:** better-auth's rate limiter defaults to in-memory storage,
which doesn't share state across Cloudflare Workers isolates. A single
long-lived `wrangler dev` process masks this in local dev.
**Fix:** `backend/src/auth/rate-limit-storage.ts` backs the rate
limiter with the `RATE_LIMIT_KV` binding (see `wrangler.toml`) via
`rateLimit.customStorage`. Run `wrangler kv namespace create RATE_LIMIT_KV`
and put the real id in `wrangler.toml` before deploying — the
placeholder id only works for local `wrangler dev`.
**Encoding requirement:** `consume()` in `rate-limit-storage.ts` is a
FIXED window — it stores `{ count, resetAt }` and never pushes `resetAt`
back. Don't "simplify" it to re-put the counter with a fresh
`expirationTtl` on every call: that makes the window slide, so any IP
with at least one request per window (an office behind one NAT) never
resets and is eventually locked out of sign-in indefinitely.
**Known limits:** KV has no atomic increment and is eventually
consistent across locations, so a tight burst can slip a few requests
past a limit. That's accepted for abuse throttling.
**Where sessions and codes live:** in Postgres (`session` and
`verification` tables), NOT in KV. Do not add `secondaryStorage` to
`auth.ts`: Better Auth would then move sessions and email-OTP values
into it, and KV can't consume a one-time code atomically or revoke a
session immediately. KV is only the rate limiter's store.

### Request guards, throttles, and DB clients
- **No DB work for requests that can't be authenticated:** route handlers
  call `hasSessionCookie()` (`auth/throttle.ts`) and return 401 *before*
  `getDb()`. Do the same in any route you add. `/api/auth/*` is the
  exception — sign-in has no cookie yet.
- **Flood limit:** `apiRateLimit()` (KV, best-effort) caps every `/api`
  request per IP at 120/min; the payments webhook path is exempt because
  it is authenticated by signature.
- **Atomic limits:** `consumeThrottle()` / `userAllowed()` do the check
  and the increment in one Postgres statement (the `auth_throttle`
  table). Use them where being slightly over the limit is a security or
  cost problem (uploads, payment provider calls, push subscribe, OTP).
  KV is only for coarse throttling.
- **Close what you open:** `getDb()` registers each postgres.js client
  with `closeDbAfterRequest()` (mounted first in `index.ts`), which ends
  them via `waitUntil` once the response is sent. Don't use `getDb()`
  from a `waitUntil` callback that outlives the request — build and close
  your own client there.
- **Origin check + security headers** run on `/api/*` in `index.ts`:
  mutating requests with an `Origin` other than `FRONTEND_URL` get 403.
- **Sessions are not cached in the cookie** (`session.cookieCache` is
  off), so sign-out / revocation / user deletion take effect on the very
  next request, at the cost of one DB round trip per authenticated
  request.

### Better Auth schema drift on upgrade
**Symptom:** `BetterAuthError: The field "X" does not exist in the
schema for the model "Y"` at runtime, even though the app typechecks.
**Cause:** better-auth has shipped schema-shape changes within 1.x
(e.g. 1.7 added a required `issuer` column to `account`). The Drizzle
schema in `backend/src/db/schema.ts` is hand-authored and does not
update itself when the dependency does.
**Fix:** `better-auth` is pinned to an exact version (not `^`) in both
`package.json` files for this reason. Before bumping it, run `bunx
@better-auth/cli generate` against a throwaway auth config (see the
better-auth changelog/upgrade guides for breaking schema changes) and
diff the result against `schema.ts` by hand.

## Conventions

- Sign-in methods are {{AUTH_METHODS}} only; don't add others unless explicitly asked.
- Auth is entirely backend-side with HTTP-only cookies — never expose
  session tokens to frontend JS, never store them in localStorage/sessionStorage.
- All backend calls from frontend go through the typed Hono RPC client
  in `frontend/src/lib/api-client.ts` — raw `fetch()` to API routes is
  not allowed, since it silently loses type safety on response shape.
- Keep `backend` and `frontend` independently deployable; frontend
  talks to backend only over HTTP, never imports backend code directly.
