// A platform version without project email policies applies the platform's policy to every project.
// The rollback warns about the projects that could then email more people.

import { readClaimedPlatformDatabase } from './platform-installer-database.ts';
import type { QueryConnection } from './platform-zero-trust-uninstall.ts';

type StoredEmailPolicy = Readonly<{
  mode: 'verified' | 'domains' | 'any';
  domains: ReadonlyArray<string>;
}>;

/** Whether `next` allows a recipient that `current` doesn't. */
function allowsMoreRecipients(current: StoredEmailPolicy, next: StoredEmailPolicy): boolean {
  if (current.mode === 'any' || next.mode === 'verified') {
    return false;
  }
  return (
    current.mode === 'verified' ||
    next.mode === 'any' ||
    next.domains.some((domain) => !current.domains.includes(domain))
  );
}

function describePolicy({ mode, domains }: StoredEmailPolicy): string {
  return mode === 'domains' ? `domains (${domains.join(', ')})` : mode;
}

export async function emailPolicyRollbackWarning(client: QueryConnection): Promise<string | null> {
  const settings = await client.query<{ value: StoredEmailPolicy }>(
    `SELECT "value" FROM "platform_settings" WHERE "key" = 'email.recipientPolicy'`,
  );
  const platform = settings.rows[0]?.value;
  // Without a saved policy the platform uses `verified`, which is the strictest one.
  if (!platform) {
    return null;
  }
  const projects = await client.query<{ slug: string; policy: StoredEmailPolicy }>(
    `SELECT p."slug", c."recipient_policy" AS "policy"
     FROM "email_project_controls" c JOIN "projects" p ON p."id" = c."project_id"
     WHERE c."recipient_policy" IS NOT NULL
     ORDER BY p."slug"`,
  );
  const affected: Array<string> = [];
  for (const { slug, policy } of projects.rows) {
    if (allowsMoreRecipients(policy, platform)) {
      affected.push(slug);
    }
  }
  return affected.length === 0
    ? null
    : `The older version ignores the email recipient policy of a single project and applies the platform's policy, ${describePolicy(platform)}. These projects can then email more people: ${affected.join(', ')}. To prevent that, set a stricter policy for the platform with \`void platform email policy-set\` before you roll back.`;
}

/** Reads the warning on a connection of its own. A plan holds no lifecycle lock. */
export function readEmailPolicyRollbackWarning(
  databaseUrl: string,
  installationId: string,
  ownershipNonce: string,
): Promise<string | null> {
  return readClaimedPlatformDatabase(
    databaseUrl,
    installationId,
    ownershipNonce,
    emailPolicyRollbackWarning,
  );
}
