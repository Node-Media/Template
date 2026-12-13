import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "drizzle-kit";

// drizzle-kit runs as a plain script — nothing loads backend/.dev.vars
// into process.env for it automatically. `wrangler dev` is the only
// thing that reads .dev.vars; Bun's own auto-env-loading only covers
// .env (and its variants), not .dev.vars. Without this, `bun run
// db:push`/db:generate/db:studio fail with a missing DATABASE_URL
// error even when .dev.vars is filled in correctly. Parse it by hand
// here instead of requiring a second, duplicate .env file.
try {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const devVarsPath = path.join(__dirname, "..", "..", ".dev.vars");
  const devVars = readFileSync(devVarsPath, "utf8");
  for (const line of devVars.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    const value = trimmed.slice(eq + 1).trim();
    if (key && !(key in process.env)) process.env[key] = value;
  }
} catch {
  // .dev.vars doesn't exist yet — fall through and let
  // dbCredentials.url below be undefined, so drizzle-kit reports its
  // own clear "connection string missing" error instead of this
  // silently doing nothing.
}

export default defineConfig({
  schema: "./src/db/schema.ts",
  out: "./drizzle",
  dialect: "postgresql",
  dbCredentials: {
    url: process.env.DATABASE_URL!,
  },
});
