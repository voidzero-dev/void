// A platform version without project email policies applies the platform's policy to every project.
// Installing one warns about the projects that could then email more people.

import type { QueryConnection } from './platform-zero-trust-uninstall.ts';

type StoredEmailPolicy = Readonly<{
  mode: 'verified' | 'domains' | 'any';
  domains: ReadonlyArray<string>;
}>;

export type LoosenedEmailPolicies = Readonly<{
  platform: StoredEmailPolicy;
  projects: ReadonlyArray<string>;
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

/** Null when no project could email more people under the platform's policy than under its own. */
export async function readLoosenedEmailPoliciesConnection(
  client: QueryConnection,
): Promise<LoosenedEmailPolicies | null> {
  // The database is older when the platform never ran a version with project policies.
  const columns = await client.query(
    `SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'email_project_controls'
       AND column_name = 'recipient_policy'`,
  );
  if (columns.rows.length === 0) {
    return null;
  }
  const settings = await client.query<{ value: StoredEmailPolicy }>(
    `SELECT "value" FROM "platform_settings" WHERE "key" = 'email.recipientPolicy'`,
  );
  const platform = settings.rows[0]?.value;
  // Without a saved policy the platform uses `verified`, which is the strictest one.
  if (!platform) {
    return null;
  }
  const own = await client.query<{ slug: string; policy: StoredEmailPolicy }>(
    `SELECT p."slug", c."recipient_policy" AS "policy"
     FROM "email_project_controls" c JOIN "projects" p ON p."id" = c."project_id"
     WHERE c."recipient_policy" IS NOT NULL
     ORDER BY p."slug"`,
  );
  const projects: Array<string> = [];
  for (const { slug, policy } of own.rows) {
    if (allowsMoreRecipients(policy, platform)) {
      projects.push(slug);
    }
  }
  return projects.length === 0 ? null : { platform, projects };
}

export function loosenedEmailPoliciesWarning(
  { platform: { mode, domains }, projects }: LoosenedEmailPolicies,
  isDisabled: boolean,
): string {
  const policy = mode === 'domains' ? `domains (${domains.join(', ')})` : mode;
  const setPolicy = 'set a stricter policy for the platform with `void platform email policy-set`';
  return [
    `The version to install ignores the email recipient policy of a single project and applies the platform's policy, ${policy}.`,
    `These projects can then email more people: ${projects.join(', ')}.`,
    isDisabled
      ? `To prevent that, first enable the platform with \`void platform enable\`, and then ${setPolicy}.`
      : `To prevent that, first ${setPolicy}.`,
  ].join(' ');
}
