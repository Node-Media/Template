import { Hono } from "hono";
import type { AuthEnv } from "../auth/auth";
import { getAuth } from "../auth/auth";
import { resolveActiveOrganization } from "../auth/org-middleware";
import { getDb } from "../db/client";
import { and, eq } from "drizzle-orm";
import { member as memberTable } from "../db/schema";
import {
  deleteFile,
  fileResponse,
  getFile,
  parseAllowedContentType,
  readBoundedBody,
  uploadFile,
  MAX_UPLOAD_BYTES,
  UploadTooLargeError,
  type StorageEnv,
} from "./client";
import { hasSessionCookie, userAllowed } from "../auth/throttle";

type Bindings = AuthEnv & StorageEnv;

// Org-scoped counterpart to storage/routes.ts's per-user single-slot
// (`users/{userId}/current`) — same shape, keyed by the caller's
// *active* organization instead (`orgs/{orgId}/current`), for an org
// logo. "Active" comes from the session the same way
// GET /api/org/current already resolves it (see org-middleware.ts) —
// this route doesn't accept an orgId in the write path, so a caller
// can never write to an org they aren't currently in.
//
// Only org owners and admins can change or remove the logo — it is
// publicly served, so write access is restricted to the roles that
// manage the org rather than every member.
async function canManageOrg(
  db: ReturnType<typeof getDb>,
  userId: string,
  organizationId: string
): Promise<boolean> {
  const [row] = await db
    .select({ role: memberTable.role })
    .from(memberTable)
    .where(and(eq(memberTable.userId, userId), eq(memberTable.organizationId, organizationId)))
    .limit(1);
  // Better Auth stores roles as a comma-separated string.
  const roles = (row?.role ?? "").split(",").map((r) => r.trim());
  return roles.includes("owner") || roles.includes("admin");
}

export const orgFilesRoutes = new Hono<{ Bindings: Bindings }>()
  .post("/org", async (c) => {
    if (!hasSessionCookie(c.req.raw.headers)) return c.json({ error: "Unauthorized" }, 401);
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
    if (!(await canManageOrg(db, session.user.id, organization.id))) {
      return c.json({ error: "Only organization owners and admins can change the logo" }, 403);
    }
    if (!(await userAllowed(db, session.user.id, "upload", { window: 3600, max: 30 }))) {
      return c.json({ error: "Too many uploads — try again later" }, 429);
    }

    const contentType = parseAllowedContentType(c.req.header("content-type"));
    if (!contentType) {
      return c.json({ error: "Unsupported file type — PNG, JPEG, WebP or GIF only" }, 415);
    }
    let body: Uint8Array;
    try {
      body = await readBoundedBody(c.req.raw);
    } catch (err) {
      if (err instanceof UploadTooLargeError) {
        return c.json({ error: `File too large — max ${MAX_UPLOAD_BYTES} bytes` }, 413);
      }
      throw err;
    }
    if (body.byteLength === 0) {
      return c.json({ error: "Empty upload" }, 400);
    }

    await uploadFile(c.env, `orgs/${organization.id}/current`, body, contentType);
    return c.json({ ok: true });
  })
  .delete("/org", async (c) => {
    if (!hasSessionCookie(c.req.raw.headers)) return c.json({ error: "Unauthorized" }, 401);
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
    if (!(await canManageOrg(db, session.user.id, organization.id))) {
      return c.json({ error: "Only organization owners and admins can remove the logo" }, 403);
    }

    await deleteFile(c.env, `orgs/${organization.id}/current`);
    return c.json({ ok: true });
  })
  // Public by design — same reasoning as GET /api/files/users/:userId
  // in storage/routes.ts: an org logo is meant to be displayed to
  // anyone viewing the org, not gated behind a session.
  .get("/orgs/:orgId", async (c) => {
    const object = await getFile(c.env, `orgs/${c.req.param("orgId")}/current`);
    if (!object) return c.json({ error: "Not found" }, 404);
    return fileResponse(object);
  });
