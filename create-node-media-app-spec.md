# create-node-media-app — Full Spec

## 0. Goal
A Bun-based CLI (`create-node-media-app`) that scaffolds a new Node Media
project in one command, with the stack and known bug-fixes already wired
in, instead of redoing setup by hand or re-explaining it to an AI agent
per project.

**Design principle:** the template lives in one place (`templates/`).
The CLI is only prompt + copy + placeholder-replace logic. Fixing or
upgrading the stack means editing the template once, not every past
clone.

---

## 1. CLI behavior

- Package name: `create-node-media-app`
- Invocation: `bunx create-node-media-app` (published) or `bun link`
  locally during development
- Prompts (via `@clack/prompts`). v1 shipped with only 1, 2 and the
  last one; the rest were added by the section 8 roadmap steps and the
  sign-in/email-provider addition below:
  1. Project name → used for folder name + `{{PROJECT_NAME}}` replacement
  2. Tenant mode → `single` | `multi`
  3. Sign-in methods → multi-select, at least one: `google`, `email-otp`
     (email code, no password — Better Auth `emailOTP` plugin)
  4. Email provider → `resend` | `cloudflare` | `none` (`none` is not
     offered when `email-otp` was picked — the code has to be sent)
  5. File storage (R2)? · Payments? → provider (`whop` | `razorpay`) ·
     Notifications → `none` | `in-app` | `push`
  6. Credentials, each skippable: `DATABASE_URL`; Google Client ID /
     Secret (only asked if `google` was picked)
  7. Create real Cloudflare resources now? (default no)
  8. Install dependencies now? → `yes` | `no` (default yes)
- Sign-in methods are applied by stripping `@auth:<method>:start/end`
  marker blocks from the copied files (`applyAuthMarkers()` in
  `src/index.ts`), not by per-combination override directories.
- Email: `templates/base` always ships a log-only
  `backend/src/email/client.ts`; the chosen provider module
  (`templates/email-resend-module/` or `templates/email-cloudflare-module/`)
  overwrites it with the same `sendEmail()` API. Every email in a
  generated project (sign-in codes, invitations, payment emails) goes
  through that one function.
- Flow:
  1. Copy `templates/base/**` → `./<project-name>`
  2. If tenant mode = `multi`, copy/merge `templates/tenant-module/**`
     into the same target, overwriting any file with the same path
  3. Walk all copied files, replace `{{PROJECT_NAME}}` with the actual
     name (kebab-case for package names, as given for display strings)
  4. `git init` in the target directory
  5. If "install now" = yes: run `bun install` inside target
  6. Print next steps (fill `.env`, `bun run setup`, `bun run dev`)
- Non-goals: no framework choice, no "eject" step, no telemetry,
  no update-checker. Don't add prompts beyond the list above without
  updating it.

---

## 2. Repo structure produced

Flat structure, matching current real projects — no Bun workspaces, no
shared `packages/` layer. Backend and frontend are two independent
folders, each with their own `package.json`. DB (Drizzle) and auth
(Better Auth) both live entirely inside `backend/` — frontend never
touches the database or auth server-side logic directly, only calls the
backend's HTTP-only-cookie session endpoints.

```
<project-name>/
├── .env.example
├── .gitignore
├── docs/
│   └── AGENT_RULES.md
├── backend/                     # Hono on Cloudflare Workers
│   ├── package.json
│   ├── wrangler.toml
│   └── src/
│       ├── index.ts
│       ├── db/
│       │   ├── schema.ts
│       │   ├── client.ts        # postgres.js per-request fix
│       │   └── drizzle.config.ts
│       ├── email/
│       │   └── client.ts        # sendEmail(): log-only, Resend or Cloudflare
│       └── auth/
│           ├── auth.ts          # Better Auth, chosen sign-in methods, http-only cookies
│           └── email-otp.ts     # only if email-code sign-in was picked
└── frontend/                    # Vite + React + TanStack Router/Query
    ├── package.json
    ├── vite.config.ts
    ├── index.html
    └── src/
        ├── main.tsx
        ├── router.tsx
        ├── routes/
        │   └── index.tsx
        ├── components/
        │   └── SignIn.tsx        # Google button and/or email-code form
        └── lib/
            ├── auth-client.ts    # calls backend session endpoints only
            └── api-client.ts     # Hono RPC client, typed against backend
```

Multi-tenant mode additionally adds/overwrites:

```
├── backend/src/auth/set-active-org.ts   # cookie-propagation workaround
├── backend/src/auth/org-middleware.ts   # resolves active org per-request
└── backend/src/db/schema.ts             # overwritten with org tables added
```

No root `package.json` or workspace manifest — `bun install` runs
separately inside `backend/` and `frontend/`, matching how current
projects are actually run.

---

## 3. Stack & pinned versions

| Layer | Choice | Version constraint |
|---|---|---|
| Package manager | Bun | `>=1.0.0` |
| Backend runtime | Cloudflare Workers | via `wrangler` `^4.157.0` (v4 needed: v3 has no local simulation of the Cloudflare Email `send_email` binding) |
| Backend framework | Hono | `^4.6.0` |
| Frontend build | Vite | `^5.4.0` |
| Frontend framework | React | `^18.3.0` |
| Frontend routing/data | TanStack Router | `^1.58.0` |
| | TanStack Query | `^5.56.0` |
| ORM | Drizzle ORM | `^0.36.0` |
| Database | Neon or Supabase Postgres | — |
| DB driver | `postgres` (postgres.js) | `^3.4.4` |
| Auth | Better Auth | `1.7.2` (exact pin — see AGENT_RULES "schema drift") |
| Sign-in methods | Google OAuth and/or email code (`emailOTP` plugin) — chosen per project | — |
| Transactional email | Resend (HTTP API via `fetch`) or Cloudflare Email Service (`send_email` binding) — chosen per project | — |
| Session strategy | HTTP-only cookies, backend-only | — |

Do not substitute any of these without an explicit decision — this
table is the thing future-you checks against when an agent suggests
"switching to Prisma" or "adding NextAuth."

---

## 4. Known bugs — must be encoded, not just documented

### Bug 1 — postgres.js module-level client in Cloudflare Workers
**Symptom:** `Cannot perform I/O on behalf of a different request`
**Cause:** Workers isolate requests; a module-scope postgres.js client
gets reused across requests.
**Fix, enforced in `backend/src/db/client.ts`:** export a `getDb(databaseUrl)`
function that instantiates the client inside the call, never at module
scope, with:
```ts
postgres(databaseUrl, { max: 1, prepare: false, fetch_types: false })
```
**Encoding requirement:** the template file itself must be written this
way (not just described in AGENT_RULES.md) — the doc is a backstop, the
code is the actual enforcement.

### Bug 2 — Better Auth `setActiveOrganization()` cookie propagation
**Symptom:** org switch appears to succeed client-side but the session
still reflects the old org on next request.
**Cause:** cookie write doesn't reliably propagate in Cloudflare Workers
+ Hono.
**Fix, in `backend/src/auth/set-active-org.ts` (tenant module only):**
direct Drizzle write to `session.activeOrganizationId`, followed by
`window.location.href = ...` on the client (full reload) — not
client-side router navigation, which reads the stale cached session.
**Encoding requirement:** this file only exists in the tenant module,
since single-tenant projects have no org concept to switch.

### Type drift between backend and frontend (no shared packages/ layer)
**Symptom:** frontend calls an API route expecting a response shape that
no longer matches what the backend actually returns — caught at runtime,
if at all, not at build time. More likely with AI agents working
backend and frontend in separate sessions with no persistent memory of
the exact route shapes.
**Cause:** flat `backend/` + `frontend/` structure has no shared types
layer, and raw `fetch()` calls to API routes are untyped by nature.
**Fix, enforced via Hono's built-in RPC mode — no workspace needed:**

Backend exports the app's type (zero runtime cost):
```ts
// backend/src/index.ts
const app = new Hono()
  .get("/api/me", (c) => c.json({ user: {...} }))
  // ...

export type AppType = typeof app;
```

Frontend imports that type only (not the runtime code) and gets a fully
typed client:
```ts
// frontend/src/lib/api-client.ts
import { hc } from "hono/client";
import type { AppType } from "../../../backend/src/index";

export const client = hc<AppType>(import.meta.env.VITE_API_URL);
```

Calling `client.api.me.$get()` is now typed against whatever the backend
actually returns — a changed response shape becomes a compile error
instead of a silent runtime bug.

**Gotcha:** this is a type-only cross-folder import. Frontend's
`tsconfig.json` must not have an `include`/`exclude` pattern that
excludes the `backend/` path from module resolution, or the type import
silently fails.
**Encoding requirement:** `frontend/src/lib/api-client.ts` ships in the
base template using this pattern by default. `AGENT_RULES.md` states
that raw `fetch()` to API routes is not allowed — all backend calls go
through this typed client.

---

## 5. AGENT_RULES.md content

Must ship in every generated project (already drafted — see below),
listing the stack table, both bugs above in the same
"symptom → cause → fix" format, and these conventions:
- Sign-in methods are only the ones the project was scaffolded with
  (Google and/or email code); don't add others unless explicitly asked
- Auth is entirely backend-side with HTTP-only cookies — never expose
  session tokens to frontend JS, never store them in localStorage/sessionStorage
- All backend calls from frontend go through the typed Hono RPC client
  in `frontend/src/lib/api-client.ts` — raw `fetch()` to API routes is
  not allowed, since it silently loses type safety on response shape
- Don't swap ORM/auth library "for simplicity" — these are fixed
  choices across all Node Media projects
- Keep `backend` and `frontend` independently deployable; frontend talks
  to backend only over HTTP, never imports backend code directly

---

## 6. Testing plan before calling v1 done

Order matters — mechanics before content:

1. Run the CLI against a **stub template** (just root files) and confirm
   prompts, copying, and `{{PROJECT_NAME}}` replacement all work
2. Swap in the real `templates/base` content, run `bunx create-node-media-app`
   into a scratch folder, run `bun run setup`, confirm `wrangler dev` and
   `vite dev` both start clean
3. Wire a real Neon/Supabase DB, confirm `db:push` works and the
   `/api/health` and `/api/me` routes respond
4. Confirm Google OAuth round-trip (sign-in → callback → session) works
   end to end
5. Only then build and test the tenant-module path (`multi` selection),
   specifically the org-switch cookie workaround
6. Generate one throwaway project and leave it running for a day before
   trusting the template on a real client project

Do not skip to step 5 before step 2–4 are solid — the tenant module is
the least-proven part and debugging it on top of an untested base makes
every failure ambiguous.

---

## 7. Open decisions — resolved

1. **Reference implementation:** none. Building from scratch — no code
   copied from TruckFlow, dental SaaS, or any other project. The known
   bugs in section 4 are still baked in, since those are specified as
   fix patterns to implement fresh, not files to copy.
2. **Distribution:** will publish to npm under a different name —
   `create-node-media-app` was a working title. Final name TBD before
   `package.json` / `bin` entry is locked.
3. **Tenant schema shape:** no conflict — TruckFlow has no org structure
   (single-user), dental SaaS does, but since the tenant module is being
   built from scratch rather than copied, this only matters as prior art
   informing the design, not a source to copy from.

---

## 8. Post-v1 feature roadmap

Order matters — each step is chosen to depend only on steps above it,
never below, so nothing gets built against a feature that doesn't
exist yet and nothing has to be retrofitted twice.

1. **Email (Resend)** — foundational, not really its own feature.
   Invite emails (`sendInvitationEmail` currently just logs to
   console), payment receipts, subscription-renewal notices,
   delete-account confirmations, and notification digests all depend
   on this existing first.
2. **File storage (Cloudflare R2, not S3)** — mostly independent, so
   do it early while it's cheap. R2 over S3 to stay consistent with
   the rest of the Cloudflare-native stack (Workers, Hyperdrive, KV) —
   one less external credential to manage. Avatars/org logos now,
   admin-panel file browsing and notification attachments later.
3. **Payment processor integration (Whop + Razorpay)** — plumbing
   only: checkout session creation, webhook receivers, signature
   verification, idempotent webhook handling, for both providers. The
   riskiest/most architecturally significant step — kept separate from
   #4 on purpose, before any business logic is layered on top.
4. **Subscriptions + one-time payments** — the business logic on top
   of #3: plans, entitlements, billing-cycle handling,
   upgrade/downgrade/cancel, one-time purchase flow. Directly depends
   on #3 existing first.
5. **In-app notifications** — build the generic mechanism (table, API,
   bell icon, mark-as-read) and wire it to real events that now exist:
   payment succeeded/failed, subscription renewed/cancelled (from
   #3/#4), invite accepted (tenant module). Built after #3/#4 so it
   has real events to attach to, not stub screens.
6. **Delete account button** — deliberately late. A correct delete has
   to cancel any active subscription (#3/#4), clean up R2 objects
   (#2), and send a confirmation email (#1). Doing this last means
   doing it once, correctly, instead of retrofitting it three times.
7. **Admin panel** — last of the build-order items. Its entire value
   is managing everything above it: users, subscriptions/payments,
   uploaded files, notification logs, triggering deletions. Built
   before those exist, it's just empty screens.
8. **Analytics** — deferred until the in-house analytics platform
   (built separately, for reuse across Node Media projects) is ready.
   No action planned here until then.

**Added after step 5 (built, 2026-11):**
- **Email-code sign-in** — a second sign-in method alongside Google:
  email in, 6-digit code out, no password (Better Auth `emailOTP`
  plugin: 5-min expiry, 3 attempts, hashed storage, 3 sends/min). The
  CLI's sign-in-methods prompt allows Google, email code, or both.
- **Cloudflare Email as a second email provider** — step 1 is no
  longer Resend-only. The email-provider prompt picks Resend or
  Cloudflare Email Service; sign-in codes, invitations and payment
  emails all go through the one provider chosen. Cloudflare's caveats
  (Workers Paid plan to send to arbitrary recipients, sender domain on
  Cloudflare DNS, Email Sending in beta) are documented in the
  generated AGENT_RULES.md.

**Additions beyond the original list, worth building alongside the
steps above rather than as separate projects:**
- **Audit log** — pairs with #7 (admin panel) and #4
  (payments/subscriptions). Once an admin can change a subscription or
  delete an account, there should be a record of who did what and
  when. Add this alongside the admin panel step.
- **Legal pages** (Terms of Service, Privacy Policy, Refund Policy) —
  both Whop and Razorpay require these live before they'll process
  real payments. Have them ready by the time #3 ships, not after.
- **Data export** ("download my data") alongside #6 — the standard
  GDPR-style pairing with account deletion, and nearly free to add
  once every subsystem is already being touched for delete.

---



GOOGLE_CLIENT_ID=1060529498804-5to2k2t6rcpqu0ugabh4navqs09fkrav.apps.googleusercontent.com 
GOOGLE_CLIENT_SECRET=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

postgresql://postgres.qguysapfcxmruvfnmewb:YOUR_PASSWORD@aws-0-ap-south-1.pooler.supabase.com:6543/postgres


Resend=re_QfMySATt_ARd9E6ER84qwvURxkRSAkV9y
