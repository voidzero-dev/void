import { and, asc, eq, lt, gte, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm';
import { generateId } from '../id.ts';
import type { DomainVerificationData } from '../schema.ts';
import { domains } from '../schema.ts';
import type { Domain } from '../types.ts';
import type { Db, DbOrTx } from './client.ts';

// --- Domains ---

export async function createDomain(
  db: Db,
  projectId: string,
  hostname: string,
  cfHostnameId: string,
  verificationData?: DomainVerificationData | null,
): Promise<Domain> {
  const id = generateId('dom');
  const [row] = await db
    .insert(domains)
    .values({
      id,
      project_id: projectId,
      hostname,
      cf_hostname_id: cfHostnameId,
      verification_data: verificationData ?? null,
    })
    .returning();
  return row;
}

/**
 * Assign a zone of the platform's Cloudflare account to a project. It needs no verification, so it is
 * active from the start.
 */
export async function createProjectDomain(
  db: Db,
  projectId: string,
  hostname: string,
  zoneId: string,
  oldSubdomainsServed: boolean,
): Promise<Domain> {
  const [row] = await db
    .insert(domains)
    .values({
      id: generateId('dom'),
      project_id: projectId,
      hostname,
      cf_hostname_id: zoneId,
      zone_setup: { step: 'access', error: null, activatedAt: null, oldSubdomainsServed },
      status: 'active',
    })
    .returning();
  return row;
}

export async function getDomainsByProjectId(
  db: Db,
  projectId: string,
): Promise<ReadonlyArray<Domain>> {
  return db
    .select()
    .from(domains)
    .where(eq(domains.project_id, projectId))
    .orderBy(asc(domains.created_at));
}

export async function getDomainsByProjectIds(
  db: Db,
  projectIds: ReadonlyArray<string>,
): Promise<Map<string, ReadonlyArray<Domain>>> {
  const allDomains = await db
    .select()
    .from(domains)
    .where(inArray(domains.project_id, projectIds))
    .orderBy(asc(domains.created_at));

  const map = new Map<string, Array<Domain>>();
  for (const d of allDomains) {
    const list = map.get(d.project_id) ?? [];
    list.push(d);
    map.set(d.project_id, list);
  }
  return map;
}

export async function getDomainByHostname(db: Db, hostname: string): Promise<Domain | null> {
  const [row] = await db.select().from(domains).where(eq(domains.hostname, hostname)).limit(1);
  return row ?? null;
}

/** The custom domain with this hostname, or null. A project domain isn't a custom domain. */
export async function getCustomDomainByHostname(db: Db, hostname: string): Promise<Domain | null> {
  const domain = await getDomainByHostname(db, hostname);
  return domain?.zone_setup ? null : domain;
}

export async function getDomainByHostnameOrCfHostnameId(
  db: Db,
  hostname: string,
  cfHostnameId: string,
): Promise<Domain | null> {
  const [row] = await db
    .select()
    .from(domains)
    .where(or(eq(domains.hostname, hostname), eq(domains.cf_hostname_id, cfHostnameId)))
    .limit(1);
  return row ?? null;
}

/** A domain in the API of a project, where every member can read it. */
export type ShownDomain = Omit<Domain, 'cf_hostname_id' | 'zone_setup'> & {
  /** The ID of the custom hostname. */
  readonly cf_hostname_id?: string;
  /** An administrator assigned the domain, so the project can't change it. */
  readonly project_domain?: true;
};

/**
 * The row of a project domain is active from the start, because its route is. This returns it as
 * pending until the domain passed the HTTPS check. Only administrators get the zone ID and the last
 * setup error, which can contain DNS records.
 */
export function shownDomain(domain: Domain): ShownDomain {
  const { cf_hostname_id, zone_setup, ...shown } = domain;
  return zone_setup
    ? { ...shown, project_domain: true, status: zone_setup.activatedAt ? shown.status : 'pending' }
    : { ...shown, cf_hostname_id };
}

/** The fields of a project domain that the project's routes need. */
export type AssignedProjectDomain = Readonly<{
  hostname: string;
  /** `*.<slug>.<platform domain>` is served as before. */
  oldSubdomainsServed: boolean;
  /** `*.<slug>.<platform domain>` is redirected to this domain. */
  redirectsOldSubdomains: boolean;
}>;

export function projectDomainOf(rows: ReadonlyArray<Domain>): AssignedProjectDomain | null {
  const row = rows.find((domain) => domain.zone_setup);
  return row?.zone_setup
    ? {
        hostname: row.hostname,
        oldSubdomainsServed: row.zone_setup.oldSubdomainsServed,
        redirectsOldSubdomains: row.zone_setup.activatedAt !== null,
      }
    : null;
}

/** The domain that an administrator assigned to the project, or null. A project has at most one. */
export async function getProjectDomain(
  db: Db,
  projectId: string,
): Promise<AssignedProjectDomain | null> {
  return projectDomainOf(
    await db
      .select()
      .from(domains)
      .where(and(eq(domains.project_id, projectId), isNotNull(domains.zone_setup)))
      .limit(1),
  );
}

/**
 * The live deployment no longer has `routing.subdomains`, so `*.<slug>.<platform domain>` is not
 * served. A later deployment with the setting must not serve it again without a certificate check.
 */
export async function stopServingOldSubdomains(db: DbOrTx, projectId: string): Promise<void> {
  await db
    .update(domains)
    .set({ zone_setup: sql`jsonb_set(${domains.zone_setup}, '{oldSubdomainsServed}', 'false')` })
    .where(
      and(
        eq(domains.project_id, projectId),
        sql`${domains.zone_setup}->>'oldSubdomainsServed' = 'true'`,
      ),
    );
}

export async function getDomain(db: Db, id: string): Promise<Domain | null> {
  const [row] = await db.select().from(domains).where(eq(domains.id, id)).limit(1);
  return row ?? null;
}

// Stale custom hostnames that never verified — for the cleanup janitor. Only
// `pending` rows are eligible; `created_at` is a string-mode timestamp so the
// cutoff is compared as an ISO string. Capped at `limit` and ordered
// oldest-first (most overdue cleaned first) so a large stale backlog cannot
// starve later hourly maintenance.
export async function getPendingDomainsOlderThan(
  db: Db,
  isoCutoff: string,
  limit: number,
): Promise<ReadonlyArray<Domain>> {
  return db
    .select()
    .from(domains)
    .where(and(eq(domains.status, 'pending'), lt(domains.created_at, isoCutoff)))
    .orderBy(asc(domains.created_at))
    .limit(limit);
}

// All pending custom-hostname rows (cron hourly reconciliation tier). Capped
// at `limit` and ordered oldest-first so domains nearest the 7-day cleanup are
// reconciled before the per-run cap truncates the batch.
export async function getPendingDomains(db: Db, limit: number): Promise<ReadonlyArray<Domain>> {
  return db
    .select()
    .from(domains)
    .where(eq(domains.status, 'pending'))
    .orderBy(asc(domains.created_at))
    .limit(limit);
}

// Recently-created pending rows (cron fast reconciliation tier).
// `created_at` is a string-mode timestamp, compared as an ISO string. Capped at
// `limit` and ordered oldest-first so the per-run cap truncates the newest
// (least urgent) domains rather than starving older ones.
export async function getPendingDomainsNewerThan(
  db: Db,
  isoCutoff: string,
  limit: number,
): Promise<ReadonlyArray<Domain>> {
  return db
    .select()
    .from(domains)
    .where(and(eq(domains.status, 'pending'), gte(domains.created_at, isoCutoff)))
    .orderBy(asc(domains.created_at))
    .limit(limit);
}

/** The hostnames of active custom domains. A project domain has its routes in its own zone. */
export async function getActiveDomainHostnames(db: Db): Promise<ReadonlyArray<string>> {
  const rows = await db
    .select({ hostname: domains.hostname })
    .from(domains)
    .where(and(eq(domains.status, 'active'), isNull(domains.zone_setup)))
    .orderBy(asc(domains.created_at));
  return rows.map(({ hostname }) => hostname);
}

export async function updateDomainStatus(
  db: Db,
  id: string,
  status: Domain['status'],
): Promise<void> {
  await db.update(domains).set({ status }).where(eq(domains.id, id));
}

export async function updateDomainVerificationData(
  db: Db,
  id: string,
  data: DomainVerificationData | null,
): Promise<void> {
  await db.update(domains).set({ verification_data: data }).where(eq(domains.id, id));
}

export async function deleteDomain(db: Db, id: string): Promise<void> {
  await db.delete(domains).where(eq(domains.id, id));
}
