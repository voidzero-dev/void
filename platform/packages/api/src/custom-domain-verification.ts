import { and, eq } from 'drizzle-orm';
import type { DbOrTx } from './db.ts';
import { generateId } from './id.ts';
import { getPlatformSetting, setPlatformSetting } from './platform-settings.ts';
import { lookupPublicDns } from './public-dns.ts';
import { domainChallenges } from './schema.ts';

/** A lowercase DNS name with at least two labels, such as a custom hostname or zone. */
export const CUSTOM_HOSTNAME_SHAPE = /^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/;

/**
 * Zones whose hostnames need a TXT record before a project can add them. A CNAME
 * to the SaaS zone alone proves ownership to Cloudflare, so in a company zone any
 * project member could otherwise claim a leftover or wildcard CNAME.
 */
const VERIFIED_ZONES_SETTING = 'domains.verifiedZones';

/** The verified zones; empty, so no hostname needs a TXT record, until an operator sets them. */
export async function getVerifiedZones(db: DbOrTx): Promise<ReadonlyArray<string>> {
  const stored = await getPlatformSetting(db, VERIFIED_ZONES_SETTING);
  return Array.isArray(stored) ? (stored as Array<string>) : [];
}

export async function setVerifiedZones(db: DbOrTx, zones: ReadonlyArray<string>): Promise<void> {
  await setPlatformSetting(db, VERIFIED_ZONES_SETTING, [...zones]);
}

export type DomainChallenge = Readonly<{ type: 'txt'; name: string; value: string }>;

/**
 * The TXT record a project must publish before Void creates `hostname`, or null
 * when the hostname is outside every verified zone, the record is published, or
 * a platform administrator approved the claim. The first call creates the
 * project's token for the hostname.
 */
export async function pendingDomainChallenge(
  db: DbOrTx,
  projectId: string,
  hostname: string,
): Promise<DomainChallenge | null> {
  const zones = await getVerifiedZones(db);
  if (!zones.some((zone) => hostname === zone || hostname.endsWith(`.${zone}`))) {
    return null;
  }
  await db
    .insert(domainChallenges)
    .values({ project_id: projectId, hostname, token: generateId('void-challenge') })
    .onConflictDoNothing();
  const [claim] = await db
    .select()
    .from(domainChallenges)
    .where(
      and(eq(domainChallenges.project_id, projectId), eq(domainChallenges.hostname, hostname)),
    );
  if (claim.approved_by) {
    return null;
  }
  const name = `_void-challenge.${hostname}`;
  // Answers arrive quoted, and a long value as several quoted strings.
  const values = (await lookupPublicDns(name, 'TXT')).map((data) =>
    data.replaceAll(/"\s*"/g, '').replaceAll(/^"|"$/g, ''),
  );
  return values.includes(claim.token) ? null : { type: 'txt', name, value: claim.token };
}

/** Let a project add `hostname` without publishing its TXT record. */
export async function approveDomainChallenge(
  db: DbOrTx,
  projectId: string,
  hostname: string,
  approvedBy: string,
): Promise<void> {
  await db
    .insert(domainChallenges)
    .values({
      project_id: projectId,
      hostname,
      token: generateId('void-challenge'),
      approved_by: approvedBy,
    })
    .onConflictDoUpdate({
      target: [domainChallenges.project_id, domainChallenges.hostname],
      set: { approved_by: approvedBy },
    });
}
