/**
 * Per-project scan rule (design doc 0095, M34), set by installation admins only:
 *
 *   inherit  the installation policy decides (the default; no settings row = inherit).
 *            Under `selected` it is not scanned, except a gate scan.
 *   always   scanned under `public` too, even while Zero Trust protects it. Under
 *            `selected` (Selected projects only) these are the only projects scanned.
 *   never    not scanned: deploys get `skipped:project_policy`, and rescans, sweeps,
 *            backfill, exposure catch-up and local checks leave it out. A gate scan
 *            (and its fallback) still runs: the rule never lets a project skip the
 *            scan before it goes public (D46).
 *
 * Policy Off still scans nothing: the rule only narrows or widens an on mode. A static or
 * SPA site has no source code: it is never scanned, whatever the rule, and its rule cannot
 * be set to `always`.
 */
import type { SecurityMode } from '@void/platform/security-policy';
import { eq, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import type { DbOrTx } from '../db.ts';
import { projects, projectZeroTrust } from '../schema.ts';
import { SecurityApiError } from './errors.ts';
import { projectSecuritySettings } from './schema.ts';

const SECURITY_PROJECT_POLICY_OVERRIDES = ['inherit', 'always', 'never'] as const;

export type SecurityProjectPolicyOverride = (typeof SECURITY_PROJECT_POLICY_OVERRIDES)[number];

/** `status_reason` of a deploy scan skipped (or a queued scan ended) by `never`. */
export const SECURITY_PROJECT_POLICY_SKIP_REASON = 'project_policy';

/**
 * `status_reason` under `selected` when the rule is not `always`: a deploy scan skipped at
 * deploy, or a queued scan ended at claim.
 */
export const SECURITY_NOT_SELECTED_SKIP_REASON = 'not_selected';

/**
 * `status_reason` of a static or SPA site's scan: a deploy scan skipped at deploy, or a
 * queued scan ended at claim. It has no source code to scan.
 */
export const SECURITY_NO_SOURCE_SKIP_REASON = 'no_source';

/** Why a static or SPA site is not scanned, as the status and refusals say it. */
export const SECURITY_NO_SOURCE_REASON = 'a static or SPA site has no source code to scan';

/** A static or SPA site (`projects.type`, set by the live deployment) has no source code. */
export function securityProjectHasNoSource(type: string): boolean {
  return type === 'static' || type === 'spa';
}

/** The project's type, as its live deployment set it. */
export async function readSecurityProjectType(db: DbOrTx, projectId: string): Promise<string> {
  const [row] = await db
    .select({ type: projects.type })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);
  return row?.type ?? 'void';
}

export function isSecurityProjectPolicyOverride(
  value: unknown,
): value is SecurityProjectPolicyOverride {
  return (
    typeof value === 'string' &&
    (SECURITY_PROJECT_POLICY_OVERRIDES as ReadonlyArray<string>).includes(value)
  );
}

/** `{override: 'inherit' | 'always' | 'never'}`. */
export function parseSecurityProjectPolicyRequest(
  body: Record<string, unknown>,
): SecurityProjectPolicyOverride {
  if (!isSecurityProjectPolicyOverride(body.override)) {
    throw SecurityApiError.invalid(
      'Send {"override":"inherit"}, {"override":"always"} or {"override":"never"}.',
    );
  }
  return body.override;
}

/** The project's rule; a project with no settings row inherits. */
export async function readSecurityProjectPolicyOverride(
  db: DbOrTx,
  projectId: string,
): Promise<SecurityProjectPolicyOverride> {
  const [row] = await db
    .select({ override: projectSecuritySettings.policy_override })
    .from(projectSecuritySettings)
    .where(eq(projectSecuritySettings.project_id, projectId))
    .limit(1);
  return isSecurityProjectPolicyOverride(row?.override) ? row.override : 'inherit';
}

/** SQL: the project (`projectIdColumn`) has the given rule. No row reads as `inherit`. */
export function securityProjectHasOverrideSql(
  projectIdColumn: SQL | { getSQL(): SQL },
  override: Exclude<SecurityProjectPolicyOverride, 'inherit'>,
): SQL {
  return sql`EXISTS (SELECT 1 FROM project_security_settings pso WHERE pso.project_id = ${projectIdColumn} AND pso.policy_override = ${override})`;
}

const protectedRow = sql`(${projectZeroTrust.status} = 'ready' AND ${projectZeroTrust.desired_protected} AND ${projectZeroTrust.effective_protected})`;

/** SQL: `projects` is a static or SPA site, which is never scanned. */
export const securityProjectHasNoSourceSql = sql`${projects.type} IN ('static', 'spa')`;

/**
 * SQL: `projects` (left-joined to `project_zero_trust`) is scanned at deploy under `mode`.
 * `protects` is `installationZeroTrustProtects`. Public requests are left out: a gate
 * scan runs whatever this says. A static or SPA site is always out.
 */
export function securityProjectInScopeSql(
  mode: Exclude<SecurityMode, 'disabled'>,
  protects: boolean,
): SQL {
  const always = securityProjectHasOverrideSql(projects.id, 'always');
  const never = securityProjectHasOverrideSql(projects.id, 'never');
  const rule =
    mode === 'selected'
      ? always
      : mode === 'public' && protects
        ? sql`(NOT ${never} AND (${always} OR NOT COALESCE(${protectedRow}, false)))`
        : sql`NOT ${never}`;
  return sql`(${rule} AND NOT ${securityProjectHasNoSourceSql})`;
}

/** Human copy for the rule, as the admin panel and the CLI preview print it. */
export const SECURITY_PROJECT_POLICY_COPY: Readonly<Record<SecurityProjectPolicyOverride, string>> =
  {
    inherit: 'follows the platform scan mode',
    always:
      'always scanned (the only projects scanned under Selected projects only), also while Zero Trust protects it',
    never: 'never scanned; a scan before it goes public still runs',
  };
