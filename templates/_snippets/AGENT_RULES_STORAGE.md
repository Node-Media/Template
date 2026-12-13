### R2 file storage works locally without a real bucket
**Symptom:** `POST /api/files/me` (or `/api/files/org`) works fine
under `wrangler dev`, but the same request fails once deployed with
something like "bucket not found" or "binding not found".
**Cause:** `wrangler dev` simulates the `[[r2_buckets]]` binding
locally (Miniflare) regardless of whether `bucket_name` in
`wrangler.toml` refers to a real bucket on the account — same
situation as the `RATE_LIMIT_KV` binding's own comment in
`wrangler.toml`. A freshly generated project either has a real bucket
(if the CLI's Cloudflare-resource setup created one) or still has the
placeholder-shaped `bucket_name` from `{{PROJECT_NAME_KEBAB}}-uploads`
with nothing created remotely — local dev can't tell the difference.
**Fix:** `wrangler r2 bucket create <name>` (matching the
`bucket_name` in `wrangler.toml`), then `wrangler deploy`.
**Design note — single-slot storage, not general file storage:**
`backend/src/storage/routes.ts` (`/api/files/me`,
`/api/files/users/:userId`) and, in multi-tenant projects,
`backend/src/storage/org-routes.ts` (`/api/files/org`,
`/api/files/orgs/:orgId`) each give one user or org exactly one
current file (`users/{id}/current` / `orgs/{id}/current`) — a fresh
upload replaces the previous one. That matches this module's stated
first use case (avatars/org logos), not general multi-file storage. A
feature that needs several files per user or org (notification
attachments, admin-panel file browsing) should add its own key scheme
on top of `uploadFile()`/`getFile()`/`deleteFile()`
(`backend/src/storage/client.ts`) rather than stretching this route.
**The `GET` routes are intentionally public** (no session check) — an
avatar/logo is meant to be visible to other users, and an `<img>` tag
won't reliably carry the session cookie cross-origin anyway. Don't
reuse this single-slot pattern for anything that needs to stay
private; that needs its own authenticated read route.

