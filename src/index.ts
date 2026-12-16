#!/usr/bin/env bun
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { createECDH, randomBytes } from "node:crypto";
import * as p from "@clack/prompts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TEMPLATES_DIR = path.join(__dirname, "..", "templates");
const BASE_DIR = path.join(TEMPLATES_DIR, "base");
const TENANT_DIR = path.join(TEMPLATES_DIR, "tenant-module");
const STORAGE_DIR = path.join(TEMPLATES_DIR, "storage-module");
const PAYMENTS_WHOP_DIR = path.join(TEMPLATES_DIR, "payments-whop-module");
const PAYMENTS_RAZORPAY_DIR = path.join(TEMPLATES_DIR, "payments-razorpay-module");
// The provider-agnostic half of the payments feature (spec section 8,
// step 4): plans config, entitlements, subscription/purchase store,
// common read routes, billing page, payment emails. Copied whenever
// payments is chosen — BEFORE the provider module — so the provider
// module's own files win any path collision (there are none today).
const PAYMENTS_COMMON_DIR = path.join(TEMPLATES_DIR, "payments-common-module");
// In-app notifications (spec section 8, step 5): notification table +
// API + a bell component mounted on every page, plus an optional Web
// Push layer. Copied whenever the notifications prompt isn't "none".
const NOTIFICATION_DIR = path.join(TEMPLATES_DIR, "notification-module");
// Overrides payments-common's payments/emails.ts with a version that
// also writes a notification row per payment event — only meaningful,
// and only copied, when BOTH the payments and notification modules were
// added (same 2-way-combo override pattern as tenant-email-override).
const PAYMENTS_NOTIFICATION_OVERRIDE_DIR = path.join(
  TEMPLATES_DIR,
  "payments-notification-override"
);
// Read-only reference content the CLI merges into a generated file —
// never copied wholesale (unlike BASE_DIR/TENANT_DIR above),
// which is exactly why it lives outside all of those trees instead of
// e.g. templates/email-resend-module/docs/ — copyDirRecursive() would have
// dropped it into the generated project's docs/ folder verbatim.
const AUTH_EMAIL_OTP_AGENT_RULES_SNIPPET = path.join(
  TEMPLATES_DIR,
  "_snippets",
  "AGENT_RULES_AUTH_EMAIL_OTP.md"
);
const STORAGE_AGENT_RULES_SNIPPET = path.join(TEMPLATES_DIR, "_snippets", "AGENT_RULES_STORAGE.md");
const NOTIFICATIONS_AGENT_RULES_SNIPPET = path.join(
  TEMPLATES_DIR,
  "_snippets",
  "AGENT_RULES_NOTIFICATIONS.md"
);
// Everything that differs between the two payment providers, keyed by
// the value the "Which payment provider?" prompt returns. main() looks
// the selected provider up here once and drives the copy + splice +
// .dev.vars + wrangler/AGENT_RULES patches off this record, so adding
// a third provider later is one more entry, not another branch in each
// step.
//   - `dir`          module directory copied wholesale into the project
//   - `envType`      env-type name its client file exports (spliced into
//                    index.ts's `type Bindings`)
//   - `clientModule` relative import path for that client file
//   - `devVars`      lines appended to backend/.dev.vars (blank values —
//                    same rationale as RESEND_API_KEY, see below)
//   - `secretNames`  names added to wrangler.toml's secrets comment
//   - `agentRules`   AGENT_RULES.md snippet spliced in
//   - `webhookHint`  one-line post-scaffold reminder about the
//                    dashboard webhook step the CLI can't do
const PAYMENTS_PROVIDERS: Record<
  string,
  {
    dir: string;
    label: string;
    envType: string;
    clientModule: string;
    devVars: string[];
    secretNames: string[];
    agentRules: string;
    webhookHint: string;
  }
> = {
  whop: {
    dir: PAYMENTS_WHOP_DIR,
    label: "Whop",
    envType: "WhopEnv",
    clientModule: "./payments/whop-client",
    devVars: ["WHOP_API_KEY=", "WHOP_WEBHOOK_SECRET="],
    secretNames: ["WHOP_API_KEY", "WHOP_WEBHOOK_SECRET"],
    agentRules: path.join(TEMPLATES_DIR, "_snippets", "AGENT_RULES_PAYMENTS_WHOP.md"),
    webhookHint:
      "Once WHOP_API_KEY/WHOP_WEBHOOK_SECRET are set, register <BACKEND_URL>/api/payments/webhook in the Whop dashboard (Developer > Webhooks) — the CLI can't do this step for you.",
  },
  razorpay: {
    dir: PAYMENTS_RAZORPAY_DIR,
    label: "Razorpay",
    envType: "RazorpayEnv",
    clientModule: "./payments/razorpay-client",
    // RAZORPAY_KEY_ID isn't strictly secret (Checkout uses it in the
    // browser — the /checkout route hands it back to the frontend), but
    // it's kept alongside the two real secrets here so all three live in
    // one place and the frontend never needs its own env var for it.
    devVars: ["RAZORPAY_KEY_ID=", "RAZORPAY_KEY_SECRET=", "RAZORPAY_WEBHOOK_SECRET="],
    secretNames: ["RAZORPAY_KEY_ID", "RAZORPAY_KEY_SECRET", "RAZORPAY_WEBHOOK_SECRET"],
    agentRules: path.join(TEMPLATES_DIR, "_snippets", "AGENT_RULES_PAYMENTS_RAZORPAY.md"),
    webhookHint:
      "Once RAZORPAY_KEY_ID/RAZORPAY_KEY_SECRET/RAZORPAY_WEBHOOK_SECRET are set, create a webhook in the Razorpay dashboard (Settings > Webhooks) pointing at <BACKEND_URL>/api/payments/webhook with the same secret you put in RAZORPAY_WEBHOOK_SECRET — the CLI can't do this step for you.",
  },
};
// Email providers, keyed by the value the "Email provider?" prompt
// returns — same record-driven pattern as PAYMENTS_PROVIDERS above.
// Base always ships a log-only backend/src/email/client.ts (so
// email-code sign-in, invitations and payment emails can import one
// sendEmail() unconditionally); the chosen provider's module overwrites
// that one file with a real implementation exporting the same API.
// That's also why there's no longer a tenant-email-override directory:
// the tenant module's invitation-email.ts always calls sendEmail(), and
// the log-only default keeps invites usable with no provider.
//   - `dir`          module directory copied wholesale into the project
//   - `devVars`      lines appended to backend/.dev.vars (blank values)
//   - `secretNames`  names added to wrangler.toml's secrets comment
//   - `wranglerVars` lines spliced into wrangler.toml's [vars], right
//                    after BACKEND_URL
//   - `wranglerAppend` block appended to the end of wrangler.toml
//   - `agentRules`   AGENT_RULES.md snippet spliced in
//   - `hint`         post-scaffold reminder about the dashboard step
//                    the CLI can't do
const EMAIL_PROVIDERS: Record<
  string,
  {
    dir: string;
    label: string;
    devVars: string[];
    secretNames: string[];
    wranglerVars: string[];
    wranglerAppend: string[];
    agentRules: string;
    hint: string;
  }
> = {
  resend: {
    dir: path.join(TEMPLATES_DIR, "email-resend-module"),
    label: "Resend",
    devVars: ["RESEND_API_KEY="],
    secretNames: ["RESEND_API_KEY"],
    wranglerVars: [
      "# Not secret — it's just the From: address on outgoing email (see",
      "# backend/src/email/client.ts), same sensitivity level as the two",
      "# URLs above. Sandbox default: only delivers to the email address on",
      "# your own Resend account, until you verify a real domain and change",
      "# this.",
      'EMAIL_FROM = "onboarding@resend.dev"',
    ],
    wranglerAppend: [],
    agentRules: path.join(TEMPLATES_DIR, "_snippets", "AGENT_RULES_EMAIL_RESEND.md"),
    hint: "Email (Resend): set RESEND_API_KEY in backend/.dev.vars — until then emails (and sign-in codes) are printed to the backend console. Verify a domain in Resend and change EMAIL_FROM in wrangler.toml before sending to real users.",
  },
  cloudflare: {
    dir: path.join(TEMPLATES_DIR, "email-cloudflare-module"),
    label: "Cloudflare Email",
    devVars: [],
    secretNames: [],
    wranglerVars: [
      "# Not secret — the From: address on outgoing email (see",
      "# backend/src/email/client.ts). Must be on a domain onboarded to",
      "# Cloudflare Email Service — this placeholder will fail outside",
      "# `wrangler dev`. See docs/AGENT_RULES.md.",
      'EMAIL_FROM = "noreply@example.com"',
    ],
    wranglerAppend: [
      "",
      "# Cloudflare Email Service (see backend/src/email/client.ts). No API",
      "# key — the binding is the credential. `wrangler dev` simulates it:",
      "# emails are logged locally, not delivered. Add `remote = true` to",
      "# send for real from local dev. Sending to arbitrary recipients needs",
      "# the Workers Paid plan and an onboarded sender domain — see",
      "# docs/AGENT_RULES.md.",
      "[[send_email]]",
      'name = "EMAIL"',
      "",
    ],
    agentRules: path.join(TEMPLATES_DIR, "_snippets", "AGENT_RULES_EMAIL_CLOUDFLARE.md"),
    hint: "Email (Cloudflare): under `wrangler dev` emails (and sign-in codes) are only logged. Before deploying: onboard your domain in Cloudflare (Compute > Email Service), set EMAIL_FROM in wrangler.toml to an address on it, and be on the Workers Paid plan to send to arbitrary users.",
  },
};
// Same idea, for storage: storage-module's own src/index.ts (base +
// file routes) would otherwise overwrite tenant-module's src/index.ts
// (base + org routes) by path, silently dropping the org routes. This
// re-overwrites index.ts a second time with the tenant+storage
// combined version and adds the org-scoped file routes alongside it —
// must be copied after both tenant-module and storage-module.
const TENANT_STORAGE_OVERRIDE_DIR = path.join(TEMPLATES_DIR, "tenant-storage-override");
// Payments does NOT get a tenant-payments-override directory the same
// way — storage's approach (a full duplicate index.ts per
// tenant×storage combination) stops scaling once a third router wants
// to mount into index.ts: 2 (tenant modes) x 2 (storage) x 2
// (payments) is 8 file variants to hand-maintain for one more module.
// Instead, splicePaymentsIntoIndex() (below, called from main()) text-
// patches whichever index.ts already exists — base's, tenant's,
// storage's, or tenant+storage's — using anchors present in all four
// (the `import { getDb }...` line, the `type Bindings = ...` line,
// and `export default app;`). It takes the provider's env-type name
// and client-module path as arguments so the same patcher works for
// both the Whop and Razorpay modules — each ships its own
// backend/src/payments/routes.ts (exporting `paymentsRoutes`) and its
// own client file (whop-client.ts / razorpay-client.ts). Payments'
// schema.ts tables (backend/src/db/schema.ts's webhook_event +
// subscription + purchase) are appended the same way, for the same
// reason, by splicePaymentsSchemaIntoSchema(). A future module that
// also needs to mount routes or add tables should extend these two
// functions rather than adding yet another combination of override
// directories. The provider-agnostic step-4 code (plans, entitlements,
// billing page) is a normal copied module — templates/payments-common-
// module — since none of it collides with base by path.

const BINARY_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".ico",
  ".woff",
  ".woff2",
  ".ttf",
  ".eot",
]);

function toKebabCase(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

// Generates a Web Push VAPID keypair (P-256). Returns both keys
// base64url-encoded: publicKey is the 65-byte uncompressed EC point
// (what pushManager.subscribe wants as applicationServerKey and what
// goes in the `vapid k=` header); privateKey is the 32-byte scalar,
// left-padded, ready to drop into a JWK `d` for crypto.subtle.
function generateVapidKeys(): { publicKey: string; privateKey: string } {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  const pub = ecdh.getPublicKey();
  let priv = ecdh.getPrivateKey();
  if (priv.length < 32) {
    priv = Buffer.concat([Buffer.alloc(32 - priv.length), priv]);
  }
  return {
    publicKey: pub.toString("base64url"),
    privateKey: priv.toString("base64url"),
  };
}

async function copyDirRecursive(src: string, dest: string) {
  await mkdir(dest, { recursive: true });
  const entries = await readdir(src, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      await copyDirRecursive(srcPath, destPath);
    } else {
      await mkdir(path.dirname(destPath), { recursive: true });
      await Bun.write(destPath, Bun.file(srcPath));
    }
  }
}

async function walkFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await walkFiles(fullPath)));
    } else {
      files.push(fullPath);
    }
  }
  return files;
}

// Text-splices payments' route mount into whatever backend/src/index.ts
// already exists (base, tenant, storage, or tenant+storage — see the
// comment on PAYMENTS_WHOP_DIR's sibling consts above for why this is
// a patch rather than a 5th/6th/7th/8th override directory). Three
// anchors, each present verbatim in all four current variants:
//   1. `import { getDb } from "./db/client";` — insert the new imports
//      right after it.
//   2. `type Bindings = ...;` — append `& <ProviderEnv>` via regex so
//      this works whether the existing type is `AuthEnv` or
//      `AuthEnv & StorageEnv`.
//   3. `export default app;` — the Hono chain's last call always ends
//      `...);` immediately before two newlines and this line; strip
//      that closing `;`, add `.route("/api/payments", paymentsRoutes)`
//      as one more chain link, and re-terminate before re-attaching
//      the rest of the file. Chaining (not a bare `app.route(...)`
//      statement after the fact) matters here — Hono's `.route()`
//      only widens the *returned* type, so calling it unchained would
//      leave `AppType = typeof app` missing the payments routes,
//      silently breaking the typed RPC client's payments calls (see
//      Bug 3 in the spec) even though the routes work fine at runtime.
// If any anchor is missing (a hand-edited index.ts, say), this no-ops
// on that anchor rather than corrupting the file — same
// only-patch-if-you-find-the-exact-anchor discipline as every other
// wrangler.toml/AGENT_RULES.md patch in this file.
// `provider.envType` is the exported env-type name (e.g. "WhopEnv",
// "RazorpayEnv"); `provider.clientModule` is the relative import path
// for the file that exports it ("./payments/whop-client",
// "./payments/razorpay-client").
function splicePaymentsIntoIndex(
  content: string,
  provider: { envType: string; clientModule: string }
): string {
  const importAnchor = 'import { getDb } from "./db/client";';
  if (content.includes(importAnchor)) {
    content = content.replace(
      importAnchor,
      `${importAnchor}\nimport { paymentsRoutes } from "./payments/routes";\nimport type { ${provider.envType} } from "${provider.clientModule}";`
    );
  }

  content = content.replace(
    /type Bindings = ([^;]+);/,
    `type Bindings = $1 & ${provider.envType};`
  );

  const exportAnchor = "\n\nexport default app;";
  const exportIdx = content.indexOf(exportAnchor);
  if (exportIdx !== -1) {
    let before = content.slice(0, exportIdx).trimEnd();
    if (before.endsWith(";")) before = before.slice(0, -1);
    content = `${before}\n  .route("/api/payments", paymentsRoutes);${content.slice(exportIdx)}`;
  }

  return content;
}

// Same idea, for the payments tables: appends them to whichever
// backend/src/db/schema.ts already exists (base's or tenant's) rather
// than shipping a payments-specific schema.ts that would overwrite one
// or the other by path. Unlike index.ts's Hono chain, table exports in
// a Drizzle schema file are independent statements with no
// ordering/typing interdependency, so a plain end-of-file append is
// enough — no anchor needed. `webhook_event` (idempotency, added in
// step 3) plus `subscription` + `purchase` (step 4 business logic). The
// only new import either variant needs is `integer` — base and tenant
// both already import pgTable/text/timestamp/boolean; add `integer` to
// their `drizzle-orm/pg-core` import if it isn't there.
function splicePaymentsSchemaIntoSchema(content: string): string {
  content = content.replace(
    /import\s*\{([^}]*)\}\s*from\s*"drizzle-orm\/pg-core";/,
    (full, names: string) =>
      /\binteger\b/.test(names)
        ? full
        : `import {${names.trimEnd()}, integer } from "drizzle-orm/pg-core";`
  );

  const block = [
    "",
    "// Payments (spec section 8, steps 3-4).",
    "// webhook_event: idempotency — every provider delivers each event at",
    "// least once. `id` is the provider's own event id, not generated here.",
    'export const webhookEvent = pgTable("webhook_event", {',
    '  id: text("id").primaryKey(),',
    '  provider: text("provider").notNull(),',
    '  type: text("type").notNull(),',
    '  receivedAt: timestamp("received_at").notNull().defaultNow(),',
    "});",
    "",
    "// One row per provider subscription (Whop membership / Razorpay",
    "// subscription). `status` is normalized across providers by the",
    "// webhook handlers; the entitlement layer reads it.",
    'export const subscription = pgTable("subscription", {',
    '  id: text("id").primaryKey(),',
    '  userId: text("user_id")',
    "    .notNull()",
    "    .references(() => user.id, { onDelete: \"cascade\" }),",
    '  provider: text("provider").notNull(),',
    '  providerSubscriptionId: text("provider_subscription_id").notNull().unique(),',
    '  planKey: text("plan_key").notNull(),',
    '  status: text("status").notNull(),',
    '  currentPeriodEnd: timestamp("current_period_end"),',
    '  cancelAtPeriodEnd: boolean("cancel_at_period_end").notNull().default(false),',
    '  // Provider-side time of the last event applied to this row (orders',
    '  // out-of-order webhooks; see subscription-store.ts).',
    '  lastEventAt: timestamp("last_event_at"),',
    '  createdAt: timestamp("created_at").notNull().defaultNow(),',
    '  updatedAt: timestamp("updated_at").notNull().defaultNow(),',
    "});",
    "",
    "// One row per completed one-time purchase. `providerPaymentId` is the",
    "// idempotency key for fulfilment.",
    'export const purchase = pgTable("purchase", {',
    '  id: text("id").primaryKey(),',
    '  userId: text("user_id")',
    "    .notNull()",
    "    .references(() => user.id, { onDelete: \"cascade\" }),",
    '  provider: text("provider").notNull(),',
    '  providerPaymentId: text("provider_payment_id").notNull().unique(),',
    '  providerReferenceId: text("provider_reference_id"),',
    '  planKey: text("plan_key"),',
    '  amount: integer("amount"),',
    '  currency: text("currency"),',
    '  status: text("status").notNull(),',
    '  createdAt: timestamp("created_at").notNull().defaultNow(),',
    "});",
    "",
  ].join("\n");
  return content.trimEnd() + "\n" + block;
}

// Notifications (spec section 8, step 5). Same splice-not-override
// reasoning as payments: mount notificationRoutes into whichever
// index.ts already exists via the same three anchors. Simpler than the
// payments splice — notificationRoutes only needs AuthEnv (already in
// `type Bindings` on every variant), so there's nothing to widen.
function spliceNotificationsIntoIndex(content: string): string {
  const importAnchor = 'import { getDb } from "./db/client";';
  if (content.includes(importAnchor)) {
    content = content.replace(
      importAnchor,
      `${importAnchor}\nimport { notificationRoutes } from "./notifications/routes";`
    );
  }

  const exportAnchor = "\n\nexport default app;";
  const exportIdx = content.indexOf(exportAnchor);
  if (exportIdx !== -1) {
    let before = content.slice(0, exportIdx).trimEnd();
    if (before.endsWith(";")) before = before.slice(0, -1);
    content = `${before}\n  .route("/api/notifications", notificationRoutes);${content.slice(
      exportIdx
    )}`;
  }

  return content;
}

// Appends the `notification` + `push_subscription` tables to whichever
// schema.ts exists. Only new pg-core import needed is `index` (base
// lacks it, tenant already has it) — same regex-extend trick as the
// payments schema splice's `integer`. push_subscription ships in both
// notification modes; it just stays empty in the in-app-only build.
function spliceNotificationsSchemaIntoSchema(content: string): string {
  content = content.replace(
    /import\s*\{([^}]*)\}\s*from\s*"drizzle-orm\/pg-core";/,
    (full, names: string) =>
      /\bindex\b/.test(names)
        ? full
        : `import {${names.trimEnd()}, index } from "drizzle-orm/pg-core";`
  );

  const block = [
    "",
    "// Notifications (spec section 8, step 5).",
    'export const notification = pgTable(',
    '  "notification",',
    "  {",
    '    id: text("id").primaryKey(),',
    '    userId: text("user_id")',
    "      .notNull()",
    "      .references(() => user.id, { onDelete: \"cascade\" }),",
    '    type: text("type").notNull(),',
    '    title: text("title").notNull(),',
    '    body: text("body"),',
    '    data: text("data"),',
    '    readAt: timestamp("read_at"),',
    '    createdAt: timestamp("created_at").notNull().defaultNow(),',
    "  },",
    "  (t) => [index(\"notification_user_id_idx\").on(t.userId)]",
    ");",
    "",
    "// One row per browser that opted into Web Push. Empty unless the",
    "// project was scaffolded with the browser-push notification mode.",
    'export const pushSubscription = pgTable("push_subscription", {',
    '  id: text("id").primaryKey(),',
    '  userId: text("user_id")',
    "    .notNull()",
    "    .references(() => user.id, { onDelete: \"cascade\" }),",
    '  endpoint: text("endpoint").notNull().unique(),',
    '  p256dh: text("p256dh").notNull(),',
    '  auth: text("auth").notNull(),',
    '  createdAt: timestamp("created_at").notNull().defaultNow(),',
    "});",
    "",
  ].join("\n");
  return content.trimEnd() + "\n" + block;
}

// Sign-in methods are applied by stripping marked blocks out of the
// copied template files, instead of shipping an override directory per
// combination (google / email-otp / both x single / multi tenant would
// be 6 copies each of auth.ts, auth-client.ts and SignIn.tsx). A block
// is delimited by a start/end marker line in whatever comment syntax
// the file uses:
//   // @auth:google:start        (ts/tsx)
//   {/* @auth:google:start */}   (inside JSX)
//   # @auth:google:start         (.dev.vars.example / toml)
//   <!-- @auth:google:start -->  (markdown)
// and closed by the same line with `:end`. A block is KEPT (markers
// removed) when every `+`-joined feature in its name is enabled —
// `google+email-otp` survives only when both are — and dropped,
// contents included, otherwise. Blocks can nest. An unbalanced marker
// throws rather than silently emitting a half-stripped file.
// `[^\n]*` rather than `.*` so a CRLF file (a template edited/checked
// out on Windows) still matches — `.` doesn't match the trailing `\r`,
// which would leave every marker unrecognized and silently keep code
// for methods that weren't picked.
const AUTH_MARKER = /^\s*(?:\/\/|#|\{\/\*|<!--)\s*@auth:([a-z0-9+-]+):(start|end)\b[^\n]*$/;

function applyAuthMarkers(content: string, enabled: Set<string>, fileLabel = "file"): string {
  const out: string[] = [];
  const stack: boolean[] = [];
  for (const line of content.split("\n")) {
    const m = line.match(AUTH_MARKER);
    if (m) {
      if (m[2] === "start") {
        stack.push(m[1].split("+").every((feature) => enabled.has(feature)));
      } else if (stack.pop() === undefined) {
        throw new Error(`Unbalanced @auth:${m[1]}:end marker in ${fileLabel}`);
      }
      continue;
    }
    if (stack.every(Boolean)) out.push(line);
  }
  if (stack.length) throw new Error(`Unclosed @auth marker block in ${fileLabel}`);
  return out.join("\n");
}

async function applyAuthMarkersInDir(targetDir: string, enabled: Set<string>) {
  for (const file of await walkFiles(targetDir)) {
    if (BINARY_EXTENSIONS.has(path.extname(file).toLowerCase())) continue;
    const content = await readFile(file, "utf8");
    if (!content.includes("@auth:")) continue;
    await writeFile(file, applyAuthMarkers(content, enabled, path.relative(targetDir, file)), "utf8");
  }
}

async function replacePlaceholders(
  targetDir: string,
  projectNameDisplay: string,
  projectNameKebab: string
) {
  const files = await walkFiles(targetDir);
  for (const file of files) {
    if (BINARY_EXTENSIONS.has(path.extname(file).toLowerCase())) continue;
    const content = await readFile(file, "utf8");
    if (!content.includes("{{PROJECT_NAME}}") && !content.includes("{{PROJECT_NAME_KEBAB}}")) {
      continue;
    }
    // package.json (and similar) files get the kebab-case form; everything
    // else gets the display string as typed by the user.
    const isPackageJson = path.basename(file) === "package.json";
    const replaced = content
      .split("{{PROJECT_NAME_KEBAB}}")
      .join(projectNameKebab)
      .split("{{PROJECT_NAME}}")
      .join(isPackageJson ? projectNameKebab : projectNameDisplay);
    await writeFile(file, replaced, "utf8");
  }
}

function run(cmd: string, args: string[], cwd: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, stdio: "inherit" });
    child.on("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${cmd} ${args.join(" ")} exited with code ${code}`));
    });
    child.on("error", reject);
  });
}

// Same as run(), but captures stdout+stderr instead of inheriting the
// terminal — used where the command's output needs to be parsed (e.g.
// pulling a real id back out of `wrangler kv namespace create`)
// rather than just shown to the user. Never rejects on a non-zero
// exit code (unlike run()) — callers here always need to inspect
// `code`/`stdout` themselves to decide what happened, since e.g.
// `wrangler whoami` "failing" just means "not logged in", not a real
// error.
function runCapture(cmd: string, args: string[], cwd: string): Promise<{ code: number; stdout: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    child.stdout?.on("data", (d) => {
      stdout += d.toString();
    });
    // wrangler writes some of what we need to parse (ids, whoami
    // status) to stderr as often as stdout — fold both into one
    // buffer rather than trying to guess which stream has it.
    child.stderr?.on("data", (d) => {
      stdout += d.toString();
    });
    child.on("exit", (code) => resolve({ code: code ?? 1, stdout }));
    child.on("error", reject);
  });
}

// Extracts a Cloudflare resource id (32 hex chars) out of wrangler's
// output. Both `wrangler kv namespace create` and `wrangler hyperdrive
// create` print the id inside a copy-pasteable config snippet — as
// `id = "..."` (TOML) or `"id": "..."` (JSON), and hyperdrive create
// also prints it inline on its own summary line ("Created new
// Hyperdrive config: ..."). Try the snippet form first since it's
// present on every wrangler version this template has been tested
// against (3.x and 4.x), then fall back to the summary line.
function extractResourceId(output: string): string | null {
  const snippetMatch = output.match(/"?id"?\s*[:=]\s*"([a-f0-9]{32})"/i);
  if (snippetMatch) return snippetMatch[1];
  const summaryMatch = output.match(/config:\s*([a-f0-9]{32})/i);
  return summaryMatch ? summaryMatch[1] : null;
}

// Best-effort: creates a real KV namespace + (if a DATABASE_URL was
// given) Hyperdrive config + (if the storage module was added) R2
// bucket on the user's Cloudflare account, and writes the real
// KV/Hyperdrive ids into backend/wrangler.toml so those placeholders
// never have to be hand-edited (the R2 bucket doesn't need this —
// see its own comment below). Every step here fails soft — if wrangler isn't
// available, login doesn't complete, or a create call errors, this
// warns and leaves whatever placeholders are still there rather than
// throwing and aborting the whole scaffold. Runs from a bare
// directory, before `bun install` — `bunx wrangler` fetches its own
// copy on demand, so it doesn't depend on backend/node_modules
// existing yet (and using whatever wrangler bunx resolves is fine
// here specifically: unlike `wrangler dev`, these are simple one-shot
// API calls, not the dev/esbuild pipeline that broke on wrangler v4
// during this template's own testing).
// Exact wrangler version used for the scaffold-time Cloudflare calls.
// These run with the user's Cloudflare login and DATABASE_URL, so don't
// let `bunx` resolve "latest" from npm at runtime. Keep in step with the
// wrangler version pinned in templates/base/backend/package.json.
const WRANGLER_PKG = "wrangler@4.157.0";

function passwordOf(url: string): string {
  try {
    return decodeURIComponent(new URL(url).password);
  } catch {
    return "";
  }
}

function redactSecrets(text: string, secrets: string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret && secret.length >= 4) out = out.split(secret).join("<redacted>");
  }
  return out;
}

async function setupCloudflareResources(
  targetDir: string,
  databaseUrl: string,
  kebabName: string,
  storageModuleAdded: boolean
) {
  const backendDir = path.join(targetDir, "backend");
  const cf = p.spinner();

  // Everything below is optional/best-effort — this whole function
  // must never be able to take the rest of the scaffold down with it.
  // A single try/catch around the entire body (not just the first
  // call) means any unexpected failure — not just the ones we already
  // anticipate (not installed, not logged in, create fails) but also
  // e.g. `bunx` itself failing to spawn partway through — degrades to
  // a warning here instead of an uncaught rejection that would
  // propagate up through main() and crash the CLI after the project's
  // files, .dev.vars, etc. have already been written to disk.
  try {
    cf.start("Checking for wrangler");
    const versionCheck = await runCapture("bunx", [WRANGLER_PKG, "--version"], backendDir);
    if (versionCheck.code !== 0) {
      cf.stop("wrangler isn't available");
      p.log.warn(
        "Couldn't run `bunx wrangler` — set up Hyperdrive/KV/R2 manually later (see the comments in backend/wrangler.toml)."
      );
      return;
    }
    cf.stop(`Found wrangler (${versionCheck.stdout.trim()})`);

    cf.start("Checking Cloudflare login");
    let whoami = await runCapture("bunx", [WRANGLER_PKG, "whoami"], backendDir);
    let loggedIn = /you are logged in|associated with the email/i.test(whoami.stdout);
    if (!loggedIn) {
      cf.stop("Not logged in to Cloudflare");
      p.log.info("Opening `wrangler login` — finish logging in in your browser to continue.");
      await run("bunx", [WRANGLER_PKG, "login"], backendDir);
      whoami = await runCapture("bunx", [WRANGLER_PKG, "whoami"], backendDir);
      loggedIn = /you are logged in|associated with the email/i.test(whoami.stdout);
      if (!loggedIn) {
        p.log.warn("Still not logged in — skipping Hyperdrive/KV/R2 setup.");
        return;
      }
    } else {
      cf.stop("Already logged in to Cloudflare");
    }

    cf.start("Creating KV namespace for rate limiting");
    const kvResult = await runCapture(
      "bunx",
      [WRANGLER_PKG, "kv", "namespace", "create", "RATE_LIMIT_KV"],
      backendDir
    );
    const kvId = extractResourceId(kvResult.stdout);
    if (kvId) {
      cf.stop("Created KV namespace");
    } else {
      cf.stop("Couldn't create KV namespace");
      p.log.warn(kvResult.stdout.trim() || "wrangler kv namespace create produced no output.");
    }

    // Only makes sense with a real DATABASE_URL to point it at —
    // unlike KV above, which rate-limiting needs regardless of
    // whether email/storage/anything else was configured.
    let hyperdriveId: string | null = null;
    if (databaseUrl) {
      cf.start("Creating Hyperdrive config");
      const hdResult = await runCapture(
        "bunx",
        [WRANGLER_PKG, "hyperdrive", "create", `${kebabName}-hyperdrive`, `--connection-string=${databaseUrl}`],
        backendDir
      );
      hyperdriveId = extractResourceId(hdResult.stdout);
      if (hyperdriveId) {
        cf.stop("Created Hyperdrive config");
      } else {
        cf.stop("Couldn't create Hyperdrive config");
        // Output can echo the connection string (and its password) back —
        // scrub both before it reaches the terminal.
        p.log.warn(
          redactSecrets(hdResult.stdout.trim(), [databaseUrl, passwordOf(databaseUrl)]) ||
            "wrangler hyperdrive create produced no output."
        );
      }
    }

    // Unlike KV/Hyperdrive, R2 binds by bucket_name, which
    // wrangler.toml already has (see main()'s r2Block) — nothing to
    // parse out of this command's output or write back afterward,
    // just create a bucket with that same name.
    let r2Created = false;
    if (storageModuleAdded) {
      cf.start("Creating R2 bucket");
      const r2Result = await runCapture(
        "bunx",
        [WRANGLER_PKG, "r2", "bucket", "create", `${kebabName}-uploads`],
        backendDir
      );
      r2Created = r2Result.code === 0;
      if (r2Created) {
        cf.stop("Created R2 bucket");
      } else {
        cf.stop("Couldn't create R2 bucket");
        p.log.warn(r2Result.stdout.trim() || "wrangler r2 bucket create produced no output.");
      }
    }

    if (!kvId && !hyperdriveId) {
      if (r2Created) p.log.info(`Created R2 bucket ${kebabName}-uploads.`);
      return;
    }

    const wranglerTomlPath = path.join(backendDir, "wrangler.toml");
    let toml = await readFile(wranglerTomlPath, "utf8");
    if (kvId) {
      toml = toml.replace('id = "REPLACE_WITH_REAL_KV_NAMESPACE_ID"', `id = "${kvId}"`);
    }
    if (hyperdriveId) {
      toml = toml.replace('id = "REPLACE_WITH_REAL_HYPERDRIVE_CONFIG_ID"', `id = "${hyperdriveId}"`);
    }
    await writeFile(wranglerTomlPath, toml, "utf8");
    p.log.info(
      `Wrote real KV/Hyperdrive ids into backend/wrangler.toml.${r2Created ? ` Created R2 bucket ${kebabName}-uploads.` : ""}`
    );
  } catch (err) {
    cf.stop("Cloudflare setup hit an unexpected error");
    p.log.warn(
      "Skipping Hyperdrive/KV/R2 automation — set them up manually later (see the comments in backend/wrangler.toml)."
    );
    p.log.warn(String(err));
  }
}

async function main() {
  p.intro("create-node-media-app");

  const projectName = await p.text({
    message: "Project name?",
    placeholder: "my-app",
    validate: (value) => {
      if (!value || !value.trim()) return "Project name is required";
      // The display name is substituted verbatim into HTML, a JSX string
      // and Markdown, so restrict it to characters that are inert in all
      // three (no quotes-breaking, tags, braces, backticks, newlines).
      if (value.length > 64) return "Project name must be 64 characters or fewer";
      if (!/^[\p{L}\p{N} ._'-]+$/u.test(value.trim())) {
        return "Use only letters, numbers, spaces, and . _ ' -";
      }
      return undefined;
    },
  });
  if (p.isCancel(projectName)) {
    p.cancel("Cancelled.");
    process.exit(1);
  }

  const tenantMode = await p.select({
    message: "Tenant mode?",
    options: [
      { value: "single", label: "single" },
      { value: "multi", label: "multi" },
    ],
  });
  if (p.isCancel(tenantMode)) {
    p.cancel("Cancelled.");
    process.exit(1);
  }

  // Sign-in methods. Any non-empty combination; applied by stripping
  // @auth marker blocks (see applyAuthMarkers()). Email code = Better
  // Auth's emailOTP plugin — no password, a 6-digit code by email.
  const authMethods = await p.multiselect({
    message: "Sign-in methods? (space to toggle)",
    options: [
      { value: "google", label: "Google" },
      { value: "email-otp", label: "Email code (no password)" },
    ],
    initialValues: ["google"],
    required: true,
  });
  if (p.isCancel(authMethods)) {
    p.cancel("Cancelled.");
    process.exit(1);
  }
  const wantsEmailOtp = authMethods.includes("email-otp");

  // Email-code sign-in can't work without a way to send the code, so
  // "none" isn't offered when it was picked. Every provider (and
  // "none") still logs emails to the console until configured, so
  // local dev works without an account either way.
  const emailProvider = await p.select({
    message: "Email provider?",
    options: [
      { value: "resend", label: "Resend" },
      { value: "cloudflare", label: "Cloudflare Email (send_email binding)" },
      ...(wantsEmailOtp ? [] : [{ value: "none", label: "none" }]),
    ],
  });
  if (p.isCancel(emailProvider)) {
    p.cancel("Cancelled.");
    process.exit(1);
  }

  const wantsStorage = await p.confirm({
    message: "Add file storage (Cloudflare R2)?",
    initialValue: true,
  });
  if (p.isCancel(wantsStorage)) {
    p.cancel("Cancelled.");
    process.exit(1);
  }

  const wantsPayments = await p.confirm({
    message: "Add payments?",
    initialValue: false,
  });
  if (p.isCancel(wantsPayments)) {
    p.cancel("Cancelled.");
    process.exit(1);
  }

  // Whop and Razorpay both ship a module (spec section 8, step 3 covers
  // both). A provider whose template directory is somehow missing (a
  // broken package publish, say) degrades to a warning and skip, same
  // as email/storage — see paymentsModuleAdded.
  let paymentsProvider: string | symbol = "";
  if (wantsPayments) {
    paymentsProvider = await p.select({
      message: "Which payment provider?",
      options: [
        { value: "whop", label: "Whop" },
        { value: "razorpay", label: "Razorpay" },
      ],
    });
    if (p.isCancel(paymentsProvider)) {
      p.cancel("Cancelled.");
      process.exit(1);
    }
  }

  // Spec section 8, step 5. "in-app" ships the table + API + bell +
  // polling; "push" adds a service worker + Web Push (an OS toast when
  // the tab is closed). A missing module directory degrades to a
  // warning and skip, same as every other module.
  const notificationMode = await p.select({
    message: "Notifications?",
    options: [
      { value: "none", label: "none" },
      { value: "in-app", label: "in-app (bell + polling)" },
      { value: "push", label: "in-app + browser push (Web Push)" },
    ],
  });
  if (p.isCancel(notificationMode)) {
    p.cancel("Cancelled.");
    process.exit(1);
  }

  // p.text()/p.password() resolve to `undefined` (not "") when the
  // user just presses Enter on an empty prompt with no
  // initialValue/defaultValue — trimming that directly throws
  // ("undefined is not an object (evaluating '...trim')"). Every
  // credential prompt below is optional (press Enter to skip and fill
  // it in later), so every answer has to be coerced through this
  // before .trim().
  function textOrBlank(answer: unknown): string {
    return typeof answer === "string" ? answer.trim() : "";
  }

  // Masked input: the URL embeds the database password, and plain-text
  // prompts echo into the terminal / scrollback / screen recordings.
  const dbUrlAnswer = await p.password({
    message: "Postgres DATABASE_URL (Neon or Supabase) — Enter to skip",
  });
  if (p.isCancel(dbUrlAnswer)) {
    p.cancel("Cancelled.");
    process.exit(1);
  }
  const databaseUrl = textOrBlank(dbUrlAnswer);

  // Only asked when Google sign-in was picked — otherwise the
  // project has no GOOGLE_* vars at all.
  let googleClientId = "";
  let googleClientSecret = "";
  if (authMethods.includes("google")) {
    const clientIdAnswer = await p.text({
      message: "Google OAuth Client ID — Enter to skip",
      placeholder: "xxxx.apps.googleusercontent.com",
    });
    if (p.isCancel(clientIdAnswer)) {
      p.cancel("Cancelled.");
      process.exit(1);
    }
    googleClientId = textOrBlank(clientIdAnswer);

    const clientSecretAnswer = await p.password({
      message: "Google OAuth Client Secret — Enter to skip",
    });
    if (p.isCancel(clientSecretAnswer)) {
      p.cancel("Cancelled.");
      process.exit(1);
    }
    googleClientSecret = textOrBlank(clientSecretAnswer);
  }

  // Hyperdrive only makes sense with a real DATABASE_URL to point it
  // at; the R2 bucket only makes sense if the storage module was
  // added. Defaults to No (unlike installNow) either way — this one
  // reaches out and creates real resources on the user's actual
  // Cloudflare account, not just local files, so it shouldn't be the
  // thing that happens by just mashing Enter through every prompt.
  let wantsCloudflareResources = false;
  if (databaseUrl || wantsStorage) {
    const resourceList = [databaseUrl && "Hyperdrive", databaseUrl && "KV namespace", wantsStorage && "R2 bucket"]
      .filter(Boolean)
      .join(" + ");
    const cfAnswer = await p.confirm({
      message:
        `Set up a real ${resourceList} on your Cloudflare account now? (needs \`wrangler login\`)` +
        (databaseUrl
          ? "\n  Note: wrangler only accepts the DB URL as a command-line argument, so it is briefly visible to other users of this machine (e.g. via `ps`). Skip this on a shared machine and run `wrangler hyperdrive create` yourself."
          : ""),
      initialValue: false,
    });
    if (p.isCancel(cfAnswer)) {
      p.cancel("Cancelled.");
      process.exit(1);
    }
    wantsCloudflareResources = cfAnswer;
  }

  const installNow = await p.confirm({
    message: "Install dependencies now?",
    initialValue: true,
  });
  if (p.isCancel(installNow)) {
    p.cancel("Cancelled.");
    process.exit(1);
  }

  await scaffold({
    projectName: projectName as string,
    tenantMode: tenantMode as "single" | "multi",
    authMethods: authMethods as AuthMethod[],
    emailProvider: emailProvider as EmailProviderChoice,
    wantsStorage,
    wantsPayments,
    paymentsProvider: typeof paymentsProvider === "string" ? paymentsProvider : "",
    notificationMode: notificationMode as NotificationMode,
    databaseUrl,
    googleClientId,
    googleClientSecret,
    wantsCloudflareResources,
    installNow,
  });
}

type AuthMethod = "google" | "email-otp";
type EmailProviderChoice = "resend" | "cloudflare" | "none";
type NotificationMode = "none" | "in-app" | "push";

export type ScaffoldOptions = {
  projectName: string;
  tenantMode: "single" | "multi";
  authMethods: AuthMethod[];
  emailProvider: EmailProviderChoice;
  wantsStorage: boolean;
  wantsPayments: boolean;
  paymentsProvider: string;
  notificationMode: NotificationMode;
  databaseUrl: string;
  googleClientId: string;
  googleClientSecret: string;
  wantsCloudflareResources: boolean;
  installNow: boolean;
};

// Everything after the prompts — split out of main() so the scaffold
// matrix can be generated non-interactively (import this file, call
// scaffold() with each combination, `cwd` pointed at a scratch dir).
async function scaffold(opts: ScaffoldOptions, cwd: string = process.cwd()) {
  const {
    projectName,
    tenantMode,
    authMethods,
    emailProvider,
    wantsStorage,
    wantsPayments,
    paymentsProvider,
    notificationMode,
    databaseUrl,
    googleClientId,
    googleClientSecret,
    wantsCloudflareResources,
    installNow,
  } = opts;
  const wantsGoogle = authMethods.includes("google");
  const wantsEmailOtp = authMethods.includes("email-otp");
  if (!wantsGoogle && !wantsEmailOtp) {
    throw new Error("At least one sign-in method is required.");
  }
  if (wantsEmailOtp && emailProvider === "none") {
    throw new Error("Email-code sign-in needs an email provider (resend or cloudflare).");
  }

  const kebabName = toKebabCase(projectName);
  if (!kebabName) {
    p.cancel(
      `"${projectName}" doesn't contain any letters or numbers to build a folder name from. Try a different project name.`
    );
    process.exit(1);
  }
  const targetDir = path.resolve(cwd, kebabName);

  if (existsSync(targetDir)) {
    p.cancel(`Directory "${kebabName}" already exists.`);
    process.exit(1);
  }

  const s = p.spinner();

  s.start(`Copying base template into ./${kebabName}`);
  await copyDirRecursive(BASE_DIR, targetDir);
  s.stop(`Copied base template into ./${kebabName}`);

  if (tenantMode === "multi") {
    if (existsSync(TENANT_DIR)) {
      s.start("Merging tenant module");
      await copyDirRecursive(TENANT_DIR, targetDir);
      s.stop("Merged tenant module");
    } else {
      p.log.warn("Tenant mode 'multi' selected, but templates/tenant-module does not exist yet — skipping.");
    }
  }

  // Single source of truth for "did the email provider's code actually
  // get copied" — every later step that writes an email-related
  // reference (provider vars in .dev.vars, EMAIL_FROM / the send_email
  // binding / the secrets comment in wrangler.toml, the AGENT_RULES.md
  // section) checks this same flag, so a missing provider directory (a
  // broken package publish, say) can't leave those references behind
  // pointing at code that was never actually added. Base's log-only
  // email/client.ts stays in place in that case.
  const emailConfig = emailProvider !== "none" ? EMAIL_PROVIDERS[emailProvider] : undefined;
  const emailModuleAdded = !!emailConfig && existsSync(emailConfig.dir);

  if (emailModuleAdded && emailConfig) {
    s.start(`Adding email module (${emailConfig.label})`);
    await copyDirRecursive(emailConfig.dir, targetDir);
    s.stop(`Added email module (${emailConfig.label})`);
  } else if (emailConfig) {
    p.log.warn(
      `templates/${path.basename(emailConfig.dir)} is missing — emails will only be logged to the console.`
    );
  }

  // Same single-source-of-truth pattern as emailModuleAdded above.
  const storageModuleAdded = wantsStorage && existsSync(STORAGE_DIR);

  if (storageModuleAdded) {
    s.start("Adding storage module");
    await copyDirRecursive(STORAGE_DIR, targetDir);
    // Overwrites tenant-module's index.ts (base + org routes) with
    // the tenant+storage combined version (base + org routes + file
    // routes) — storage-module's own index.ts just overwrote it with
    // base + file routes, silently dropping the org routes, so this
    // has to run after both copies, in this order.
    if (tenantMode === "multi" && existsSync(TENANT_STORAGE_OVERRIDE_DIR)) {
      await copyDirRecursive(TENANT_STORAGE_OVERRIDE_DIR, targetDir);
    }
    s.stop("Added storage module");
  } else if (wantsStorage) {
    p.log.warn("templates/storage-module is missing — skipping storage setup.");
  }

  // Both providers are looked up in PAYMENTS_PROVIDERS (see its comment
  // above); a selection whose module directory is missing degrades to a
  // warning and skip, same missing-directory pattern as email/storage.
  const paymentsConfig =
    typeof paymentsProvider === "string" ? PAYMENTS_PROVIDERS[paymentsProvider] : undefined;
  const paymentsModuleAdded = !!paymentsConfig && existsSync(paymentsConfig.dir);

  if (paymentsModuleAdded && paymentsConfig) {
    s.start(`Adding payments module (${paymentsConfig.label})`);
    // Provider-agnostic layer first (plans, entitlements, billing page),
    // then the provider module on top. Missing common dir degrades the
    // same way as a missing provider dir — but that would be a broken
    // publish, so just warn and carry on with the provider files.
    if (existsSync(PAYMENTS_COMMON_DIR)) {
      await copyDirRecursive(PAYMENTS_COMMON_DIR, targetDir);
    } else {
      p.log.warn("templates/payments-common-module is missing — billing page / entitlements won't be added.");
    }
    await copyDirRecursive(paymentsConfig.dir, targetDir);
    // Text-splice, not a copied override directory — see the comment
    // on PAYMENTS_WHOP_DIR's sibling consts above for why.
    const indexPath = path.join(targetDir, "backend", "src", "index.ts");
    if (existsSync(indexPath)) {
      const indexTs = await readFile(indexPath, "utf8");
      await writeFile(
        indexPath,
        splicePaymentsIntoIndex(indexTs, {
          envType: paymentsConfig.envType,
          clientModule: paymentsConfig.clientModule,
        }),
        "utf8"
      );
    }
    const schemaPath = path.join(targetDir, "backend", "src", "db", "schema.ts");
    if (existsSync(schemaPath)) {
      const schemaTs = await readFile(schemaPath, "utf8");
      await writeFile(schemaPath, splicePaymentsSchemaIntoSchema(schemaTs), "utf8");
    }
    s.stop(`Added payments module (${paymentsConfig.label})`);
  } else if (wantsPayments) {
    p.log.warn(
      `templates/${paymentsConfig ? path.basename(paymentsConfig.dir) : "payments-*-module"} is missing — skipping payments setup.`
    );
  }

  // Notifications (spec section 8, step 5). Copied after payments so its
  // __root.tsx / schema splice land on top; then, if payments is also
  // present, the override swaps payments/emails.ts for the version that
  // also writes a notification row (2-way combo, same pattern as
  // tenant-email-override).
  const notificationModuleAdded = notificationMode !== "none" && existsSync(NOTIFICATION_DIR);
  const pushEnabled = notificationMode === "push" && notificationModuleAdded;

  if (notificationModuleAdded) {
    s.start("Adding notification module");
    await copyDirRecursive(NOTIFICATION_DIR, targetDir);

    const indexPath = path.join(targetDir, "backend", "src", "index.ts");
    if (existsSync(indexPath)) {
      const indexTs = await readFile(indexPath, "utf8");
      await writeFile(indexPath, spliceNotificationsIntoIndex(indexTs), "utf8");
    }
    const schemaPath = path.join(targetDir, "backend", "src", "db", "schema.ts");
    if (existsSync(schemaPath)) {
      const schemaTs = await readFile(schemaPath, "utf8");
      await writeFile(schemaPath, spliceNotificationsSchemaIntoSchema(schemaTs), "utf8");
    }
    if (paymentsModuleAdded && existsSync(PAYMENTS_NOTIFICATION_OVERRIDE_DIR)) {
      await copyDirRecursive(PAYMENTS_NOTIFICATION_OVERRIDE_DIR, targetDir);
    }
    s.stop(`Added notification module${pushEnabled ? " (with browser push)" : ""}`);
  } else if (notificationMode !== "none") {
    p.log.warn("templates/notification-module is missing — skipping notification setup.");
  }

  // Sign-in methods: strip the @auth marker blocks for methods that
  // weren't picked (see applyAuthMarkers()). Must run after every module
  // copy, since tenant-module ships its own marked auth.ts /
  // auth-client.ts over base's.
  s.start("Applying sign-in methods");
  const enabledAuth = new Set<string>(authMethods);
  await applyAuthMarkersInDir(targetDir, enabledAuth);
  if (!wantsEmailOtp) {
    const otpPath = path.join(targetDir, "backend", "src", "auth", "email-otp.ts");
    if (existsSync(otpPath)) await rm(otpPath);
  }
  const authLabel = [wantsGoogle && "Google OAuth", wantsEmailOtp && "email code (emailOTP plugin, no password)"]
    .filter(Boolean)
    .join(" + ");
  const agentRulesPathForAuth = path.join(targetDir, "docs", "AGENT_RULES.md");
  if (existsSync(agentRulesPathForAuth)) {
    let agentRules = (await readFile(agentRulesPathForAuth, "utf8")).split("{{AUTH_METHODS}}").join(authLabel);
    const anchor = "### Better Auth schema drift on upgrade";
    if (wantsEmailOtp && existsSync(AUTH_EMAIL_OTP_AGENT_RULES_SNIPPET) && agentRules.includes(anchor)) {
      // The snippet carries its own @auth markers (the Google
      // account-linking note), and the in-place pass above has already
      // run, so strip them here.
      const snippet = applyAuthMarkers(
        await readFile(AUTH_EMAIL_OTP_AGENT_RULES_SNIPPET, "utf8"),
        enabledAuth,
        "AGENT_RULES_AUTH_EMAIL_OTP.md"
      );
      agentRules = agentRules.replace(anchor, snippet + anchor);
    }
    await writeFile(agentRulesPathForAuth, agentRules, "utf8");
  }
  s.stop(`Sign-in methods: ${authLabel}`);

  s.start("Replacing {{PROJECT_NAME}} placeholders");
  await replacePlaceholders(targetDir, projectName, kebabName);
  s.stop("Replaced placeholders");

  // BETTER_AUTH_SECRET doesn't need to be typed in — just generate a
  // real random one directly, same as `openssl rand -base64 32`.
  const betterAuthSecret = randomBytes(32).toString("base64");

  // Web Push VAPID keypair — a P-256 ECDSA key, generated here (like
  // BETTER_AUTH_SECRET) so the browser-push mode works out of the box.
  // Public key = 65-byte uncompressed point; private key = 32-byte
  // scalar; both base64url, the format both the Push API and the
  // Worker's crypto.subtle expect.
  const vapid = pushEnabled ? generateVapidKeys() : null;

  s.start("Writing backend/.dev.vars and frontend/.env");
  const backendDevVars = [
    `DATABASE_URL=${databaseUrl}`,
    ...(wantsGoogle ? [`GOOGLE_CLIENT_ID=${googleClientId}`, `GOOGLE_CLIENT_SECRET=${googleClientSecret}`] : []),
    `BETTER_AUTH_SECRET=${betterAuthSecret}`,
    // Only present if an email provider that needs a secret was added
    // (Resend: RESEND_API_KEY; Cloudflare Email has none — the binding
    // is the credential). Not prompted for (sendEmail() falls back to
    // logging without a real value), just written blank so the line
    // isn't silently missing.
    ...(emailModuleAdded && emailConfig ? emailConfig.devVars : []),
    // Blank for the same reason as RESEND_API_KEY above — the payments
    // client degrades to a null return / hard rejection without these
    // rather than needing them at scaffold time (see docs/AGENT_RULES.md's
    // payments section). Exact set depends on the provider.
    ...(paymentsModuleAdded && paymentsConfig ? paymentsConfig.devVars : []),
    // Real generated values (unlike the blank lines above) — browser
    // push needs them present to work. Change VAPID_SUBJECT to a real
    // mailto:/https:// contact before sending real pushes.
    ...(pushEnabled && vapid
      ? [
          `VAPID_PUBLIC_KEY=${vapid.publicKey}`,
          `VAPID_PRIVATE_KEY=${vapid.privateKey}`,
          "VAPID_SUBJECT=mailto:admin@example.com",
        ]
      : []),
    "",
  ].join("\n");
  await writeFile(path.join(targetDir, "backend", ".dev.vars"), backendDevVars, { encoding: "utf8", mode: 0o600 });
  const frontendEnv = [
    "VITE_API_URL=http://localhost:8787",
    // Not secret — the browser needs it to subscribe to push.
    ...(pushEnabled && vapid ? [`VITE_VAPID_PUBLIC_KEY=${vapid.publicKey}`] : []),
    "",
  ].join("\n");
  await writeFile(path.join(targetDir, "frontend", ".env"), frontendEnv, { encoding: "utf8", mode: 0o600 });
  s.stop("Wrote backend/.dev.vars and frontend/.env");

  // wrangler.toml's [[hyperdrive]] block ships with a placeholder
  // localConnectionString. getDb(env) always prefers
  // env.HYPERDRIVE.connectionString whenever the binding exists, and
  // `wrangler dev` simulates it from localConnectionString — so left
  // alone, the real DATABASE_URL is never used locally. The real URL
  // contains the DB password and wrangler.toml is committed, so it must
  // NOT be written there. Wrangler lets the same value come from the
  // WRANGLER_HYPERDRIVE_LOCAL_CONNECTION_STRING_<BINDING> env var, which
  // it reads from backend/.env (gitignored, written 0600).
  if (databaseUrl) {
    await writeFile(
      path.join(targetDir, "backend", ".env"),
      `WRANGLER_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE=${databaseUrl}\n`,
      { encoding: "utf8", mode: 0o600 }
    );
    p.log.info(
      "Wrote the local Hyperdrive connection string to backend/.env (gitignored) — it is not stored in wrangler.toml."
    );
  }

  // Without Google, drop GOOGLE_CLIENT_ID/SECRET from wrangler.toml's
  // secrets comment — it would otherwise tell the next person to set
  // secrets nothing reads. Runs before the other secrets-comment
  // patches, which regex-match whatever this leaves.
  if (!wantsGoogle) {
    const wranglerTomlPath = path.join(targetDir, "backend", "wrangler.toml");
    if (existsSync(wranglerTomlPath)) {
      const wranglerToml = await readFile(wranglerTomlPath, "utf8");
      await writeFile(
        wranglerTomlPath,
        wranglerToml.replace(
          "# Non-secret vars go here. Secrets (DATABASE_URL, GOOGLE_CLIENT_ID,\n# GOOGLE_CLIENT_SECRET, BETTER_AUTH_SECRET) are set via:",
          "# Non-secret vars go here. Secrets (DATABASE_URL,\n# BETTER_AUTH_SECRET) are set via:"
        ),
        "utf8"
      );
    }
  }

  // Email provider: splices EMAIL_FROM into wrangler.toml's [vars] (it
  // isn't secret — same sensitivity as FRONTEND_URL/BACKEND_URL right
  // above it, so it doesn't belong in .dev.vars), names the provider's
  // secrets (if any) in that block's own comment, appends any binding
  // block (Cloudflare's [[send_email]]), and splices the provider's
  // AGENT_RULES section. Only applied when the provider module was
  // actually copied (emailModuleAdded — see its own comment).
  if (emailModuleAdded && emailConfig) {
    const wranglerTomlPath = path.join(targetDir, "backend", "wrangler.toml");
    if (existsSync(wranglerTomlPath)) {
      let wranglerToml = await readFile(wranglerTomlPath, "utf8");
      if (emailConfig.secretNames.length) {
        const secretsLineMatch = wranglerToml.match(/^# .*\) are set via:$/m);
        if (secretsLineMatch) {
          const line = secretsLineMatch[0];
          wranglerToml = wranglerToml.replace(
            line,
            line.replace(/\) are set via:$/, `, ${emailConfig.secretNames.join(", ")}) are set via:`)
          );
        }
      }
      wranglerToml = wranglerToml.replace(
        'BACKEND_URL = "http://localhost:8787"',
        ['BACKEND_URL = "http://localhost:8787"', ...emailConfig.wranglerVars].join("\n")
      );
      if (emailConfig.wranglerAppend.length) {
        wranglerToml = wranglerToml.trimEnd() + "\n" + emailConfig.wranglerAppend.join("\n");
      }
      await writeFile(wranglerTomlPath, wranglerToml, "utf8");
    }

    const agentRulesPath = path.join(targetDir, "docs", "AGENT_RULES.md");
    if (existsSync(agentRulesPath) && existsSync(emailConfig.agentRules)) {
      const agentRules = await readFile(agentRulesPath, "utf8");
      const anchor = "### Better Auth schema drift on upgrade";
      if (agentRules.includes(anchor)) {
        const snippet = await readFile(emailConfig.agentRules, "utf8");
        await writeFile(agentRulesPath, agentRules.replace(anchor, snippet + anchor), "utf8");
      }
    }
  }

  // Appends a [[r2_buckets]] block to wrangler.toml — unlike
  // KV/Hyperdrive, R2 binds by name, not id, so there's no
  // placeholder-then-patch dance: `bucket_name` can just be the real
  // name from the start, and setupCloudflareResources() below (if the
  // user opts in) only has to create a bucket with that same name,
  // never write anything back into this file. Appended at the file's
  // end instead of matched against an anchor — the block doesn't need
  // to sit next to anything else in wrangler.toml, and appending is
  // one less thing that can silently no-op if base's wrangler.toml
  // wording ever changes.
  if (storageModuleAdded) {
    const wranglerTomlPath = path.join(targetDir, "backend", "wrangler.toml");
    if (existsSync(wranglerTomlPath)) {
      const wranglerToml = await readFile(wranglerTomlPath, "utf8");
      const r2Block = [
        "",
        "# Backs file storage (avatars/org logos — see",
        "# backend/src/storage/client.ts). `wrangler dev` simulates this",
        "# locally regardless of whether `bucket_name` refers to a real bucket",
        "# on your account. Before deploying, run:",
        `#   wrangler r2 bucket create ${kebabName}-uploads`,
        "[[r2_buckets]]",
        'binding = "FILE_BUCKET"',
        `bucket_name = "${kebabName}-uploads"`,
        "",
      ].join("\n");
      await writeFile(wranglerTomlPath, wranglerToml.trimEnd() + "\n" + r2Block, "utf8");
    }

    const agentRulesPath = path.join(targetDir, "docs", "AGENT_RULES.md");
    if (existsSync(agentRulesPath) && existsSync(STORAGE_AGENT_RULES_SNIPPET)) {
      const agentRules = await readFile(agentRulesPath, "utf8");
      const anchor = "### Better Auth schema drift on upgrade";
      if (agentRules.includes(anchor)) {
        const snippet = await readFile(STORAGE_AGENT_RULES_SNIPPET, "utf8");
        await writeFile(agentRulesPath, agentRules.replace(anchor, snippet + anchor), "utf8");
      }
    }
  }

  // Same secrets-comment update as email's, but regex-based instead of
  // matched against a literal string — by the time this runs, that
  // comment may already read either the original
  // "...BETTER_AUTH_SECRET) are set via:" or email's own patched
  // "...RESEND_API_KEY) are set via:", and this has to work against
  // whichever one is actually there.
  if (paymentsModuleAdded && paymentsConfig) {
    const wranglerTomlPath = path.join(targetDir, "backend", "wrangler.toml");
    if (existsSync(wranglerTomlPath)) {
      const wranglerToml = await readFile(wranglerTomlPath, "utf8");
      const secretsLineMatch = wranglerToml.match(/^# .*\) are set via:$/m);
      if (secretsLineMatch) {
        const line = secretsLineMatch[0];
        const patchedLine = line.replace(
          /\) are set via:$/,
          `, ${paymentsConfig.secretNames.join(", ")}) are set via:`
        );
        await writeFile(wranglerTomlPath, wranglerToml.replace(line, patchedLine), "utf8");
      }
    }

    const agentRulesPath = path.join(targetDir, "docs", "AGENT_RULES.md");
    if (existsSync(agentRulesPath) && existsSync(paymentsConfig.agentRules)) {
      const agentRules = await readFile(agentRulesPath, "utf8");
      const anchor = "### Better Auth schema drift on upgrade";
      if (agentRules.includes(anchor)) {
        const snippet = await readFile(paymentsConfig.agentRules, "utf8");
        await writeFile(agentRulesPath, agentRules.replace(anchor, snippet + anchor), "utf8");
      }
    }
  }

  // Notifications: name the VAPID secrets in wrangler.toml's own comment
  // (push mode only — the same regex the payments block uses, tolerant
  // of whatever email/payments already patched onto that line), and
  // splice the AGENT_RULES section (both modes).
  if (notificationModuleAdded) {
    const wranglerTomlPath = path.join(targetDir, "backend", "wrangler.toml");
    if (pushEnabled && existsSync(wranglerTomlPath)) {
      const wranglerToml = await readFile(wranglerTomlPath, "utf8");
      const secretsLineMatch = wranglerToml.match(/^# .*\) are set via:$/m);
      if (secretsLineMatch) {
        const line = secretsLineMatch[0];
        const patchedLine = line.replace(
          /\) are set via:$/,
          ", VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT) are set via:"
        );
        await writeFile(wranglerTomlPath, wranglerToml.replace(line, patchedLine), "utf8");
      }
    }

    const agentRulesPath = path.join(targetDir, "docs", "AGENT_RULES.md");
    if (existsSync(agentRulesPath) && existsSync(NOTIFICATIONS_AGENT_RULES_SNIPPET)) {
      const agentRules = await readFile(agentRulesPath, "utf8");
      const anchor = "### Better Auth schema drift on upgrade";
      if (agentRules.includes(anchor)) {
        const snippet = await readFile(NOTIFICATIONS_AGENT_RULES_SNIPPET, "utf8");
        await writeFile(agentRulesPath, agentRules.replace(anchor, snippet + anchor), "utf8");
      }
    }
  }

  const missingCredentials = !databaseUrl || (wantsGoogle && (!googleClientId || !googleClientSecret));
  if (missingCredentials) {
    p.log.warn(
      "Some credentials were left blank — fill in the missing ones in backend/.dev.vars before running the backend."
    );
  }

  if (emailModuleAdded && emailConfig) {
    p.log.info(emailConfig.hint);
  }
  if (wantsEmailOtp) {
    p.log.info(
      "Email-code sign-in: until your email provider is configured, the 6-digit code is printed in the backend console (`bun run dev` in backend/)."
    );
  }

  if (paymentsModuleAdded && paymentsConfig) {
    p.log.info(paymentsConfig.webhookHint);
    p.log.info(
      "Edit backend/src/payments/plans.ts with your dashboard plan ids — checkout returns 400 for a plan whose id is still blank. The billing page is at /billing."
    );
  }

  if (notificationModuleAdded) {
    p.log.info(
      "Notifications: the bell is on every page. Call createNotification(db, env, { userId, type, title, body }) from your own routes — see docs/AGENT_RULES.md."
    );
    if (pushEnabled) {
      p.log.info(
        "Browser push: VAPID keys were generated into backend/.dev.vars. Set VAPID_SUBJECT to a real contact and `wrangler secret put` all three for production. Push needs HTTPS (localhost counts)."
      );
    }
  }

  if (wantsCloudflareResources) {
    await setupCloudflareResources(targetDir, databaseUrl, kebabName, storageModuleAdded);
  }

  s.start("Running git init");
  try {
    await run("git", ["init"], targetDir);
    s.stop("Initialized git repository");
  } catch (err) {
    s.stop("git init failed (continuing)");
    p.log.warn(String(err));
  }

  if (installNow) {
    for (const dir of ["backend", "frontend"]) {
      const depDir = path.join(targetDir, dir);
      if (!existsSync(depDir)) continue;
      s.start(`Running bun install in ${dir}/`);
      try {
        await run("bun", ["install"], depDir);
        s.stop(`Installed dependencies in ${dir}/`);
      } catch (err) {
        s.stop(`bun install failed in ${dir}/`);
        p.log.error(String(err));
      }
    }
  }

  const nextSteps = [
    `Done. Next steps:`,
    `  cd ${kebabName}`,
    ...(missingCredentials
      ? [`  fill in the blank(s) in backend/.dev.vars`]
      : []),
    `  cd backend && bun run db:push   (creates the tables)`,
    `  bun run dev                     (in backend/, then again in frontend/, in two terminals)`,
  ];
  p.outro(nextSteps.join("\n"));
}

// Guard so the file can be imported (by tests, e.g. the scaffold matrix
// check) without kicking off the interactive prompts. `bun src/index.ts`
// / the published `bin` entry still run main() exactly as before.
if (import.meta.main) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

export {
  scaffold,
  applyAuthMarkers,
  splicePaymentsIntoIndex,
  splicePaymentsSchemaIntoSchema,
  spliceNotificationsIntoIndex,
  spliceNotificationsSchemaIntoSchema,
};
