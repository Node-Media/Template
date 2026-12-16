import { pgTable, text, timestamp, boolean, integer, bigint, index, uniqueIndex } from "drizzle-orm/pg-core";

// Better Auth core tables. Shape must match what the Better Auth
// Drizzle adapter expects — do not rename columns without checking
// the adapter's field mapping.

export const user = pgTable("user", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  emailVerified: boolean("email_verified").notNull().default(false),
  image: text("image"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export const session = pgTable("session", {
  id: text("id").primaryKey(),
  userId: text("user_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  token: text("token").notNull().unique(),
  expiresAt: timestamp("expires_at").notNull(),
  ipAddress: text("ip_address"),
  userAgent: text("user_agent"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (table) => [index("session_user_id_idx").on(table.userId)]);

export const account = pgTable("account", {
  id: text("id").primaryKey(),
  userId: text("user_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  accountId: text("account_id").notNull(),
  providerId: text("provider_id").notNull(),
  // Added in better-auth 1.7 (account identity scoped by issuer —
  // see https://better-auth.com/docs/guides/1-7-upgrade-guide). Must
  // stay in sync with whatever better-auth version is actually
  // installed; re-run `bunx @better-auth/cli generate` against
  // src/auth/auth.ts after any better-auth upgrade to check for drift.
  issuer: text("issuer").notNull(),
  accessToken: text("access_token"),
  refreshToken: text("refresh_token"),
  accessTokenExpiresAt: timestamp("access_token_expires_at"),
  refreshTokenExpiresAt: timestamp("refresh_token_expires_at"),
  scope: text("scope"),
  idToken: text("id_token"),
  password: text("password"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (table) => [
  // Better Auth 1.7 expects account identity unique per (issuer, accountId).
  uniqueIndex("account_issuer_account_id_idx").on(table.issuer, table.accountId),
  index("account_user_id_idx").on(table.userId),
]);

export const verification = pgTable("verification", {
  id: text("id").primaryKey(),
  identifier: text("identifier").notNull(),
  value: text("value").notNull(),
  expiresAt: timestamp("expires_at").notNull(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (table) => [index("verification_identifier_idx").on(table.identifier)]);

// Atomic fixed-window counters for security-sensitive throttles (per-email
// OTP sends/attempts, per-user expensive routes). See auth/throttle.ts —
// one upsert statement per check, so concurrent requests can't race past a
// limit the way a KV get-then-put can.
export const authThrottle = pgTable("auth_throttle", {
  key: text("key").primaryKey(),
  count: integer("count").notNull(),
  // epoch ms of the current window's start
  windowStart: bigint("window_start", { mode: "number" }).notNull(),
});
