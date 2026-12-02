import { sql } from 'drizzle-orm';
import type { Tx } from './db.ts';
import { OperatorError } from './operator/common.ts';

/** A downgrade checks for Workflow state while holding the exclusive session lock.
 * Keep the shared lock until this transaction saves its first incompatible row.
 */
export async function guardWorkflowStateWrite(tx: Tx): Promise<void> {
  const table = await tx.execute<{ present: boolean }>(
    sql`SELECT to_regclass('public.__void_platform_installation') IS NOT NULL AS present`,
  );
  if (!table.rows[0]?.present) {
    return;
  }
  const result = await tx.execute<{ acquired: boolean; supported: boolean }>(sql`
    SELECT pg_try_advisory_xact_lock_shared(hashtextextended(
      'void-platform-lifecycle-v1:' || installation_id || ':' || ownership_nonce, 0
    )) AS acquired,
    (lifecycle_manifest->'managedWorkflows') IS NOT DISTINCT FROM '1'::jsonb AS supported
    FROM public.__void_platform_installation WHERE singleton = true
  `);
  if (!result.rows[0]?.acquired) {
    throw new OperatorError(
      409,
      'Finish the installation lifecycle operation and retry.',
      'lifecycle_busy',
    );
  }
  if (!result.rows[0].supported) {
    throw new OperatorError(
      409,
      'The active platform runtime does not support managed Workflows.',
      'workflow_runtime_unsupported',
    );
  }
}
