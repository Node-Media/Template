// Thin wrapper around the R2 binding — not an HTTP client like
// email/client.ts's sendEmail(). R2 buckets are reached through
// `env.FILE_BUCKET` (an R2Bucket, wired in wrangler.toml's
// [[r2_buckets]] block), not a fetch() call, so there's no API key to
// manage and no SDK to pick between: the binding *is* the SDK here.
export type StorageEnv = {
  FILE_BUCKET: R2Bucket;
};

// 10 MB. Workers' own request-body limit is higher than this, but an
// unbounded upload endpoint is an easy way to let one request tie up
// a Worker (and rack up R2 storage) far past what any real use case
// here (avatars, org logos, small attachments) needs. Raise this only
// alongside whatever route sets a bigger UI-facing limit — the two
// should agree, not just this one.
export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

// Keys aren't user input verbatim — see routes.ts's buildFileKey().
// This just does the R2 put(), same fire-and-throw contract as any
// other DB/storage call in this template (unlike sendEmail(), a
// failed upload should fail the request, not degrade silently — there
// is no "log it and move on" fallback that makes sense for "the file
// the user just picked never got saved").
export async function uploadFile(
  env: StorageEnv,
  key: string,
  data: ReadableStream | ArrayBuffer | Uint8Array,
  contentType: string
): Promise<void> {
  await env.FILE_BUCKET.put(key, data, {
    httpMetadata: { contentType },
  });
}

export async function getFile(env: StorageEnv, key: string): Promise<R2ObjectBody | null> {
  return env.FILE_BUCKET.get(key);
}

export async function deleteFile(env: StorageEnv, key: string): Promise<void> {
  await env.FILE_BUCKET.delete(key);
}

// Raster images only. SVG, HTML and anything else the browser might
// execute is rejected: files are served from the API origin, which also
// hosts /api/auth/* and carries the session cookie, so a script-capable
// upload would be stored XSS on the auth origin.
export const ALLOWED_UPLOAD_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);

// Normalises a Content-Type header ("image/PNG; charset=x") and returns
// it only if it is on the allowlist.
export function parseAllowedContentType(header: string | undefined | null): string | null {
  const type = (header ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  return ALLOWED_UPLOAD_TYPES.has(type) ? type : null;
}

export class UploadTooLargeError extends Error {}

// Reads the request body while enforcing MAX_UPLOAD_BYTES, so an
// oversized upload is rejected after at most MAX_UPLOAD_BYTES + one
// chunk instead of being buffered whole first.
export async function readBoundedBody(req: Request, max = MAX_UPLOAD_BYTES): Promise<Uint8Array> {
  const declared = Number(req.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > max) throw new UploadTooLargeError();
  if (!req.body) return new Uint8Array(0);

  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => {});
      throw new UploadTooLargeError();
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

// Serves a stored object with headers that stop the browser from
// treating it as anything but an inert image. Stored content types that
// are no longer on the allowlist (e.g. written by an older version)
// fall back to octet-stream + attachment.
export function fileResponse(object: R2ObjectBody): Response {
  const stored = object.httpMetadata?.contentType?.toLowerCase();
  const safe = stored && ALLOWED_UPLOAD_TYPES.has(stored) ? stored : null;
  return new Response(object.body, {
    headers: {
      "Content-Type": safe ?? "application/octet-stream",
      "Content-Disposition": safe ? "inline" : "attachment",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "Cross-Origin-Resource-Policy": "cross-origin",
      "Cache-Control": "public, max-age=300",
    },
  });
}
