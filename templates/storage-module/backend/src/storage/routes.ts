import { Hono } from "hono";
import type { AuthEnv } from "../auth/auth";
import { getAuth } from "../auth/auth";
import { getDb } from "../db/client";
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

// Single-slot-per-user file storage: each user has at most one
// current file (key `users/{userId}/current`), and a fresh upload
// replaces it rather than accumulating. That matches this module's
// stated first use case (spec section 8, step 2) — an avatar or
// profile picture — not general-purpose multi-file storage. A future
// feature that needs several files per user (notification
// attachments, admin-panel file browsing) should add its own keyspace
// under `uploadFile()`/`getFile()` rather than stretching this route
// to do both jobs.
//
// GET /api/files/users/:userId is deliberately unauthenticated — an
// avatar/logo is meant to be displayed to other users (in an <img>
// tag, which won't reliably carry the session cookie cross-origin
// anyway), so "public read, owner-only write" is the right default
// here, not an oversight. Don't reuse this single-slot pattern for
// anything that needs to stay private — that needs its own
// authenticated read route.
export const filesRoutes = new Hono<{ Bindings: Bindings }>()
  .post("/me", async (c) => {
    if (!hasSessionCookie(c.req.raw.headers)) return c.json({ error: "Unauthorized" }, 401);
    const db = getDb(c.env);
    const auth = getAuth(c.env, db);
    const session = await auth.api.getSession({ headers: c.req.raw.headers });
    if (!session) return c.json({ error: "Unauthorized" }, 401);
    // Uploads write to R2 (storage cost) and buffer up to 10 MB in the
    // Worker: cap them per user.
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

    const key = `users/${session.user.id}/current`;
    await uploadFile(c.env, key, body, contentType);
    return c.json({ ok: true });
  })
  .get("/me", async (c) => {
    if (!hasSessionCookie(c.req.raw.headers)) return c.json({ error: "Unauthorized" }, 401);
    const auth = getAuth(c.env, getDb(c.env));
    const session = await auth.api.getSession({ headers: c.req.raw.headers });
    if (!session) return c.json({ error: "Unauthorized" }, 401);

    const object = await getFile(c.env, `users/${session.user.id}/current`);
    if (!object) return c.json({ error: "Not found" }, 404);
    return fileResponse(object);
  })
  .delete("/me", async (c) => {
    if (!hasSessionCookie(c.req.raw.headers)) return c.json({ error: "Unauthorized" }, 401);
    const auth = getAuth(c.env, getDb(c.env));
    const session = await auth.api.getSession({ headers: c.req.raw.headers });
    if (!session) return c.json({ error: "Unauthorized" }, 401);

    await deleteFile(c.env, `users/${session.user.id}/current`);
    return c.json({ ok: true });
  })
  // Public by design — see the module comment above.
  .get("/users/:userId", async (c) => {
    const object = await getFile(c.env, `users/${c.req.param("userId")}/current`);
    if (!object) return c.json({ error: "Not found" }, 404);
    return fileResponse(object);
  });
