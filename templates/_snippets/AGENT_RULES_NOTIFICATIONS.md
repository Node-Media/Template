### In-app notifications: nothing shows up until you call createNotification
**Symptom:** the bell is on every page but never has anything in it, even
after events (payments, sign-ups) that "should" notify someone.
**Cause:** by design. The notification module ships the *mechanism* —
table, API, bell, polling, (optional) push — not a set of triggers. A
row only appears when something calls `createNotification`.
**Fix:** from any backend route/handler:
```ts
import { createNotification } from "./notifications/store";
// inside a handler, with `db = getDb(c.env)`:
await createNotification(db, c.env, {
  userId: someUserId,
  type: "thing.happened",          // free-form dotted string, your call
  title: "Something happened",
  body: "Optional detail line.",   // optional
  data: { thingId: "..." },        // optional, JSON-serialisable
});
```
It writes the row and (only if browser push is configured) fires a push.
It never throws — safe to call after you've already committed the real
work.

`createNotification` **awaits** the browser-push fan-out (each send is
capped at 5s). That's fine for a webhook or a background action; on a
latency-critical user-facing request, wrap it so the response isn't held
up: `c.executionCtx.waitUntil(createNotification(db, c.env, { ... }))`.

**Payment events are wired for you** (when the payments module is also
installed): `backend/src/payments/emails.ts` was swapped for a version
that calls `createNotification` for every `subscription.started` /
`subscription.renewed` / `subscription.canceled` / `payment.failed` /
`purchase.completed`, alongside the email.

**How the bell updates:** `NotificationBell` polls `GET
/api/notifications/list` every `NOTIFICATION_POLL_MS` (60s, a constant in
that file) AND refetches whenever the tab regains focus (instant when
the user comes back). There is no server push to the browser for in-app
updates — that would need a persistent connection (WebSocket/SSE via a
Durable Object), which this template deliberately avoids.

**Marking read:** opening the dropdown marks everything read
(`POST /api/notifications/read` `{ all: true }`); `{ id }` marks one.

### Browser push (only if you picked the "browser push" mode)
`VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` / `VAPID_SUBJECT` are in
`backend/.dev.vars` (generated at scaffold time); `VITE_VAPID_PUBLIC_KEY`
is in `frontend/.env`. For production, `wrangler secret put` all three
backend values and change `VAPID_SUBJECT` to a real `mailto:` / `https://`.

- The push is **payloadless** — `backend/src/notifications/push.ts` sends
  a VAPID-signed POST with an empty body. `frontend/public/sw.js` shows a
  generic "New notification" toast that deep-links into the app; the real
  content is in the bell. Rich per-message toasts require encrypting the
  payload (RFC 8291: ECDH + HKDF + AES-128-GCM) in `push.ts` and reading
  `event.data` in `sw.js` — not shipped.
- Push needs a secure context: `localhost` works in dev, production needs
  HTTPS.
- **iOS/Safari** only delivers Web Push to a site the user has "Added to
  Home Screen" as a PWA (iOS 16.4+). Desktop Chrome/Firefox/Edge and
  Android Chrome work normally.
- Expired subscriptions (404/410 from the push service) are deleted
  automatically on the next send.
- The `vapid` `Authorization` scheme (RFC 8292) is what FCM and Mozilla
  autopush expect today. A very old push endpoint wanting the split
  `Crypto-Key` + `Authorization: WebPush` form would need `push.ts`
  adjusted.

### Recipe: notify on "invitation accepted" (multi-tenant only)
Accepting an invite runs entirely inside Better Auth's organization
plugin, so there's no template code on that path yet. Add a database
hook in `backend/src/auth/auth.ts` — inside the `betterAuth({ ... })`
config, alongside `plugins`:
```ts
databaseHooks: {
  member: {
    create: {
      after: async (member) => {
        try {
          const { and, eq, desc } = await import("drizzle-orm");
          const { invitation, organization, user } = await import("../db/schema");
          const { createNotification } = await import("../notifications/store");
          // who joined + which org
          const [joiner] = await db.select({ email: user.email })
            .from(user).where(eq(user.id, member.userId)).limit(1);
          const [org] = await db.select({ name: organization.name })
            .from(organization).where(eq(organization.id, member.organizationId)).limit(1);
          if (!joiner?.email) return;
          // the invitation they accepted -> its inviter
          const [inv] = await db.select({ inviterId: invitation.inviterId })
            .from(invitation)
            .where(and(
              eq(invitation.organizationId, member.organizationId),
              eq(invitation.email, joiner.email),
            ))
            .orderBy(desc(invitation.createdAt)).limit(1);
          if (!inv?.inviterId) return;   // e.g. the org creator's own membership
          await createNotification(db, env, {
            userId: inv.inviterId,
            type: "invite.accepted",
            title: `${joiner.email} joined ${org?.name ?? "your organization"}`,
          });
        } catch (err) {
          console.error(`[notifications] invite hook failed: ${String(err)}`);
        }
      },
    },
  },
},
```
`db` and `env` are already in scope inside `getAuth(env, db)`.

