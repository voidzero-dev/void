import { isBrowserRequestRate } from '@void/platform/plans';
import type { BrowserRequestRate } from '@void/platform/plans';
import { sql } from 'drizzle-orm';
import type { DbOrTx } from './db.ts';
import { setPlatformSetting } from './platform-settings.ts';

/**
 * A project's own Browser Run Quick Action rate, which replaces its plan's
 * `browserRequestsPer10Seconds`. Kept in platform settings; the effective rate is
 * published to ROUTING KV by `setProjectBrowserRate`.
 */
export function projectBrowserRateSetting(projectId: string): string {
  return `browser-rate:project:${projectId}`;
}

/**
 * Reads the override in a write statement, so a cached read cannot republish a
 * rate an operator has just replaced.
 */
export async function readProjectBrowserRateOverride(
  db: DbOrTx,
  projectId: string,
): Promise<BrowserRequestRate | null> {
  const result = await db.execute<{ value: unknown }>(
    sql`UPDATE "platform_settings" SET "key" = "key" WHERE "key" = ${projectBrowserRateSetting(projectId)}
      RETURNING "value"`,
  );
  const value = result.rows[0]?.value;
  return isBrowserRequestRate(value) ? value : null;
}

/** `null` removes the override, so the project follows its plan again. */
export async function writeProjectBrowserRateOverride(
  db: DbOrTx,
  projectId: string,
  rate: BrowserRequestRate | null,
): Promise<void> {
  if (rate === null) {
    await db.execute(
      sql`DELETE FROM "platform_settings" WHERE "key" = ${projectBrowserRateSetting(projectId)}`,
    );
  } else {
    await setPlatformSetting(db, projectBrowserRateSetting(projectId), rate);
  }
}
