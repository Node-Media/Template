# AGENTS.md — instructions for the coding agent building this CLI

This file governs how an AI agent (Claude Code) should approach building
`create-node-media-app` itself. This is NOT the file that ships inside
generated end-user projects — that's `templates/base/docs/AGENT_RULES.md`,
a separate file with a separate audience (whoever later works inside a
generated project). Do not merge these two files or their content.

## Source of truth
The full spec is `create-node-media-app-spec.md` in this repo. Read it
before writing any code. If something here and the spec disagree, the
spec wins — update this file to match, don't silently follow AGENTS.md.

## Build from scratch
No code is being copied from any existing project (TruckFlow, dental
SaaS, or others). Write the backend, frontend, and tenant module fresh.
The three known-bug fixes in spec section 4 are still mandatory — they
are specified as fix patterns to implement, not files to port over.
Do not skip them because "we're not copying that project anymore."

## Build order — do not reorder
1. CLI mechanics first, against a stub template (root files only:
   `.env.example`, `.gitignore`, `docs/AGENT_RULES.md`). Confirm prompts,
   copying, and `{{PROJECT_NAME}}` replacement work before writing any
   real backend/frontend code.
2. Real `backend/` content: Hono app, Drizzle schema, Better Auth config
   with Google OAuth and HTTP-only cookies, the per-request Postgres
   client fix (Bug 1).
3. Real `frontend/` content: Vite + React + TanStack Router/Query, the
   `auth-client.ts` (calls backend session endpoints only), and the
   Hono RPC `api-client.ts` (Bug 3 — typed client, no raw `fetch()` to
   API routes).
4. Run the full base-only project end to end: `wrangler dev`, `vite dev`,
   a real Neon/Supabase DB, `db:push`, Google OAuth round-trip. Do not
   proceed to step 5 until this works.
5. Tenant module: org schema, org middleware, the
   `setActiveOrganization()` cookie-propagation workaround (Bug 2). Test
   the org-switch flow specifically — it's the least-proven part.
6. One throwaway generated project, left running, before this is
   considered done.

## Hard constraints — do not deviate without asking
- Stack table in spec section 3 is fixed. Don't substitute Prisma,
  NextAuth, npm/yarn/pnpm, or any other library "for simplicity."
- No Bun workspaces, no shared `packages/` layer. `backend/` and
  `frontend/` are flat sibling folders, matching real projects.
- Auth is backend-only, HTTP-only cookies. Never expose session tokens
  to frontend JS or suggest localStorage/sessionStorage for them.
- Frontend never calls API routes with raw `fetch()` — always through
  the typed Hono RPC client.
- Final npm package name is not yet decided (was `create-node-media-app`
  as a working title). Ask before publishing or hardcoding it anywhere
  that's expensive to rename later (README badges, CLI banner text).

## When something in the spec turns out to be wrong
Say so and propose the fix — don't silently deviate from spec section 2
(repo structure) or section 4 (known bugs) without flagging it, since
those were deliberately locked after earlier back-and-forth, not
defaults left unexamined.
