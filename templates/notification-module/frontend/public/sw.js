/* Service worker for browser push (spec section 8 step 5).
 *
 * The push message carries NO payload — it only wakes this worker, which
 * shows a generic toast. The actual notification content lives in the
 * in-app bell (which polls / refetches on focus). To send rich toasts
 * instead, the server has to encrypt the payload per RFC 8291 — see
 * docs/AGENT_RULES.md.
 *
 * Plain JS on purpose: it lives in public/ (not src/), so it isn't
 * type-checked and ships to the site root as /sw.js with root scope.
 */

self.addEventListener("push", (event) => {
  event.waitUntil(
    self.registration.showNotification("New notification", {
      body: "Open the app to see your latest notifications.",
      tag: "app-notification",
      renotify: true,
      data: { url: "/" },
    })
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || "/";
  event.waitUntil(
    self.clients
      .matchAll({ type: "window", includeUncontrolled: true })
      .then((clientList) => {
        for (const client of clientList) {
          if ("focus" in client) return client.focus();
        }
        return self.clients.openWindow(url);
      })
  );
});
