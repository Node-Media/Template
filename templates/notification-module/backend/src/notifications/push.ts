import { eq } from "drizzle-orm";
import type { Db } from "../db/client";
import { pushSubscription } from "../db/schema";

export type VapidEnv = {
  // base64url, 65-byte uncompressed P-256 point (0x04 || X || Y)
  VAPID_PUBLIC_KEY?: string;
  // base64url, 32-byte scalar
  VAPID_PRIVATE_KEY?: string;
  // "mailto:you@example.com" or an https:// URL — the push service uses
  // it to contact you about misbehaving pushes.
  VAPID_SUBJECT?: string;
};

// The push services browsers actually hand out endpoints on. Checking the
// hostname against this list (rather than trying to recognise "private"
// hosts) is what makes the check sound: a name like 127.0.0.1.nip.io or a
// DNS-rebinding domain looks public but resolves to an internal address,
// and a Worker can't resolve DNS to check. If your users are on a browser
// whose push service isn't listed, add its host suffix here.
const PUSH_SERVICE_HOSTS = [
  "fcm.googleapis.com", //            Chrome, Edge, Brave, Opera, Samsung Internet
  "android.googleapis.com", //        legacy GCM endpoints
  "updates.push.services.mozilla.com", // Firefox
  "push.apple.com", //                Safari / iOS web push (web.push.apple.com)
  "notify.windows.com", //            Windows Notification Service (legacy Edge)
];

// Accepts only https endpoints on a known push service. Anything else
// (http, IP literals, localhost, internal names, lookalike domains,
// credentials in the URL) is an attempt to aim the server's outbound
// fetch somewhere it shouldn't go.
export function isSafePushEndpoint(endpoint: string): boolean {
  if (endpoint.length > 2048) return false;
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  if (url.protocol !== "https:") return false;
  if (url.username || url.password) return false;
  if (url.port && url.port !== "443") return false;
  const host = url.hostname.toLowerCase();
  if (!host.includes(".") || host.endsWith(".")) return false;
  if (host === "localhost" || host.endsWith(".localhost")) return false;
  if (host.endsWith(".local") || host.endsWith(".internal")) return false;
  // IPv4 literal or IPv6 literal
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.startsWith("[")) return false;
  return PUSH_SERVICE_HOSTS.some((h) => host === h || host.endsWith("." + h));
}

type Sub = { endpoint: string; p256dh: string; auth: string };

// Sends a PAYLOADLESS Web Push (RFC 8030). No encrypted body, so no
// RFC 8291 content-encryption crypto — the push just wakes the service
// worker, which shows a generic toast (frontend/public/sw.js). The only
// thing built here is the VAPID auth header (RFC 8292): a short-lived
// ES256 JWT signed with the server's VAPID key, so the push service
// knows the request is from us.
//
// Never throws. A 404/410 means the browser dropped this subscription —
// the row is deleted so we stop trying it.
export async function sendWebPush(db: Db, env: VapidEnv, sub: Sub): Promise<void> {
  if (!env.VAPID_PUBLIC_KEY || !env.VAPID_PRIVATE_KEY || !env.VAPID_SUBJECT) return;
  // Re-validate at send time: rows written before validation existed (or
  // by another code path) must not be fetched either.
  if (!isSafePushEndpoint(sub.endpoint)) {
    await db.delete(pushSubscription).where(eq(pushSubscription.endpoint, sub.endpoint));
    return;
  }
  try {
    const audience = new URL(sub.endpoint).origin;
    const jwt = await vapidJwt(
      env.VAPID_PRIVATE_KEY,
      env.VAPID_PUBLIC_KEY,
      env.VAPID_SUBJECT,
      audience
    );
    const res = await fetch(sub.endpoint, {
      method: "POST",
      // No body — this is a payloadless push (RFC 8030 §5). `Content-Length`
      // is a forbidden fetch header (the runtime sets it), so it's omitted.
      // Bound the call: createNotification awaits this fan-out, so a hung
      // push endpoint must not stall the request that triggered it.
      signal: AbortSignal.timeout(5000),
      // Never follow redirects — a push service has no reason to send us
      // elsewhere, and following would carry the VAPID header along.
      redirect: "manual",
      headers: {
        TTL: "60",
        Authorization: `vapid t=${jwt}, k=${env.VAPID_PUBLIC_KEY}`,
      },
    });
    if (res.status >= 300 && res.status < 400) {
      await db.delete(pushSubscription).where(eq(pushSubscription.endpoint, sub.endpoint));
    } else if (res.status === 404 || res.status === 410) {
      await db.delete(pushSubscription).where(eq(pushSubscription.endpoint, sub.endpoint));
    } else if (!res.ok) {
      // Status only. The body comes from a third-party (and, before
      // endpoint validation, attacker-chosen) server: don't buffer it or
      // let it flood the logs.
      console.error(`[notifications] push ${res.status} for ${new URL(sub.endpoint).host}`);
      await res.body?.cancel().catch(() => {});
    }
  } catch (err) {
    console.error(`[notifications] push send failed: ${String(err)}`);
  }
}

async function vapidJwt(
  privateKeyB64Url: string,
  publicKeyB64Url: string,
  subject: string,
  audience: string
): Promise<string> {
  const header = b64url(JSON.stringify({ typ: "JWT", alg: "ES256" }));
  const payload = b64url(
    JSON.stringify({
      aud: audience,
      exp: Math.floor(Date.now() / 1000) + 12 * 60 * 60,
      sub: subject,
    })
  );
  const signingInput = `${header}.${payload}`;

  // Rebuild a JWK from the raw VAPID keys: d = private scalar, x/y = the
  // two halves of the uncompressed public point (skip the leading 0x04).
  const pub = b64urlDecode(publicKeyB64Url);
  const key = await crypto.subtle.importKey(
    "jwk",
    {
      kty: "EC",
      crv: "P-256",
      d: privateKeyB64Url,
      x: b64url(pub.slice(1, 33)),
      y: b64url(pub.slice(33, 65)),
      ext: true,
    },
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"]
  );

  // crypto.subtle ECDSA returns the raw r||s pair (IEEE P1363) — exactly
  // the JWS ES256 signature format, no DER unwrapping needed.
  const sig = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    new TextEncoder().encode(signingInput)
  );
  return `${signingInput}.${b64url(new Uint8Array(sig))}`;
}

function b64url(input: string | Uint8Array): string {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function b64urlDecode(s: string): Uint8Array {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
