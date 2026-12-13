import { apiClient } from "./api-client";

// Browser-push enablement (spec section 8 step 5). Only reachable when the
// project was scaffolded with the "browser push" notification mode —
// NotificationBell hides the entry point unless VITE_VAPID_PUBLIC_KEY is
// set. Registers the service worker at /sw.js (served from
// frontend/public/), subscribes via the Push API, and hands the
// subscription to the backend.

export function getPushSupported(): boolean {
  return (
    typeof window !== "undefined" &&
    "serviceWorker" in navigator &&
    "PushManager" in window &&
    "Notification" in window
  );
}

export function getPushPermission(): NotificationPermission | "unsupported" {
  if (!getPushSupported()) return "unsupported";
  return Notification.permission;
}

export async function enableBrowserPush(vapidPublicKey: string): Promise<void> {
  if (!getPushSupported()) throw new Error("Push isn't supported in this browser");

  const permission = await Notification.requestPermission();
  if (permission !== "granted") throw new Error("Notification permission was denied");

  const registration = await navigator.serviceWorker.register("/sw.js");
  await navigator.serviceWorker.ready;

  const existing = await registration.pushManager.getSubscription();
  const subscription =
    existing ??
    (await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToArrayBuffer(vapidPublicKey),
    }));

  const json = subscription.toJSON();
  if (!json.endpoint || !json.keys?.p256dh || !json.keys?.auth) {
    throw new Error("Incomplete push subscription");
  }

  const res = await apiClient.api.notifications.push.subscribe.$post({
    json: {
      endpoint: json.endpoint,
      keys: { p256dh: json.keys.p256dh, auth: json.keys.auth },
    },
  });
  if (!res.ok) throw new Error("Backend rejected the push subscription");
}

function urlBase64ToArrayBuffer(base64: string): ArrayBuffer {
  const padding = "=".repeat((4 - (base64.length % 4)) % 4);
  const normalized = (base64 + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(normalized);
  const buffer = new ArrayBuffer(raw.length);
  const out = new Uint8Array(buffer);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return buffer;
}
