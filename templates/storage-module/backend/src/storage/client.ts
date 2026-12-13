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
  data: ReadableStream | ArrayBuffer,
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
