import { and, eq } from "drizzle-orm";
import type { Db } from "../db/client";
import { member as memberTable, organization as organizationTable } from "../db/schema";

// Resolves the caller's active org: re-checks membership (in case
// they were removed from the org since the session was created) and
// returns the organization row, or null.
//
// Takes an existing `db` rather than building its own — the caller
// (see backend/src/index.ts) already opened one Postgres connection
// to resolve the session; reusing it here instead of calling getDb()
// again avoids paying Postgres connection-setup cost a second time
// (see the comment on getAuth() in auth.ts for why that matters).
export async function resolveActiveOrganization(
  db: Db,
  userId: string,
  activeOrganizationId: string | null | undefined
): Promise<typeof organizationTable.$inferSelect | null> {
  if (!activeOrganizationId) return null;

  const [row] = await db
    .select({ organization: organizationTable })
    .from(memberTable)
    .innerJoin(organizationTable, eq(organizationTable.id, memberTable.organizationId))
    .where(and(eq(memberTable.userId, userId), eq(memberTable.organizationId, activeOrganizationId)))
    .limit(1);

  return row?.organization ?? null;
}
