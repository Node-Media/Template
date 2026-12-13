import { Hono } from "hono";
import type { AuthEnv } from "../auth/auth";
import { getAuth } from "../auth/auth";
import { resolveActiveOrganization } from "../auth/org-middleware";
import { getDb } from "../db/client";
import { deleteFile, getFile, uploadFile, MAX_UPLOAD_BYTES, type StorageEnv } from "./client";

type Bindings = AuthEnv & StorageEnv;

// Org-scoped counterpart to storage/routes.ts's per-user single-slot
// (`users/{userId}/current`) — same shape, keyed by the caller's
// *active* organization instead (`orgs/{orgId}/current`), for an org
// logo. "Active" comes from the session the same way
// GET /api/org/current already resolves it (see org-middleware.ts) —
// this route doesn't accept an orgId in the write path, so a caller
// can never write to an org they aren't currently in.
//
// Membership alone is enough to write here (no owner/admin check) —
// deliberately permissive for a first pass. If a real project wants
// "only admins can change the logo", gate the POST/DELETE handlers
// below on the caller's role in `member` the same way any other
// admin-only org action would.
export const orgFilesRoutes = new Hono<{ Bindings: Bindings }>()
  .post("/org", async (c) => {
    const db = getDb(c.env);
    const auth = getAuth(c.env, db);
    const session = await auth.api.getSession({ headers: c.req.raw.headers });
    if (!session) return c.json({ error: "Unauthorized" }, 401);
    const organization = await resolveActiveOrganization(
      db,
      session.user.id,
      session.session.activeOrganizationId
    );
    if (!organization) return c.json({ error: "No active organization" }, 400);

    const contentType = c.req.header("content-type") || "application/octet-stream";
    const body = await c.req.arrayBuffer();
    if (body.byteLength === 0) {
      return c.json({ error: "Empty upload" }, 400);
    }
    if (body.byteLength > MAX_UPLOAD_BYTES) {
      return c.json({ error: `File too large — max ${MAX_UPLOAD_BYTES} bytes` }, 413);
    }

    await uploadFile(c.env, `orgs/${organization.id}/current`, body, contentType);
    return c.json({ ok: true });
  })
  .delete("/org", async (c) => {
    const db = getDb(c.env);
    const auth = getAuth(c.env, db);
    const session = await auth.api.getSession({ headers: c.req.raw.headers });
    if (!session) return c.json({ error: "Unauthorized" }, 401);
    const organization = await resolveActiveOrganization(
      db,
      session.user.id,
      session.session.activeOrganizationId
    );
    if (!organization) return c.json({ error: "No active organization" }, 400);

    await deleteFile(c.env, `orgs/${organization.id}/current`);
    return c.json({ ok: true });
  })
  // Public by design — same reasoning as GET /api/files/users/:userId
  // in storage/routes.ts: an org logo is meant to be displayed to
  // anyone viewing the org, not gated behind a session.
  .get("/orgs/:orgId", async (c) => {
    const object = await getFile(c.env, `orgs/${c.req.param("orgId")}/current`);
    if (!object) return c.json({ error: "Not found" }, 404);
    return new Response(object.body, {
      headers: { "Content-Type": object.httpMetadata?.contentType ?? "application/octet-stream" },
    });
  });
