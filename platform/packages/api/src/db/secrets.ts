import { and, asc, eq, sql } from 'drizzle-orm';
import { generateId } from '../id.ts';
import { recordProjectAuditEvent } from '../project-audit.ts';
import type { ProjectAuditActor, ProjectAuditCredential } from '../project-audit.ts';
import { projectSecrets, projectDatabaseCredentials } from '../schema.ts';
import type { ProjectDatabaseCredentials, ProjectSecret } from '../types.ts';
import type { Db } from './client.ts';

// --- Project secrets ---

function secretAuditDetails(secret: string, credential: ProjectAuditCredential | undefined) {
  return credential ? { secret, credential } : { secret };
}

export async function listProjectSecretNames(
  db: Db,
  projectId: string,
): Promise<ReadonlyArray<{ name: string }>> {
  return db
    .select({ name: projectSecrets.name })
    .from(projectSecrets)
    .where(eq(projectSecrets.project_id, projectId))
    .orderBy(asc(projectSecrets.name));
}

export async function getProjectSecrets(
  db: Db,
  projectId: string,
): Promise<ReadonlyArray<ProjectSecret>> {
  return db
    .select()
    .from(projectSecrets)
    .where(eq(projectSecrets.project_id, projectId))
    .orderBy(asc(projectSecrets.name));
}

/** Write a project secret and record who wrote it, by name only, in the project's history. */
export async function upsertProjectSecret(
  db: Db,
  args: Readonly<{
    projectId: string;
    name: string;
    ciphertext: string;
    iv: string;
    keyVersion: string;
    managedReason?: string;
    actor: ProjectAuditActor;
    /** The CI credential that made the change, named in the audit entry. */
    credential?: ProjectAuditCredential;
  }>,
): Promise<ProjectSecret> {
  const { projectId, name, ciphertext, iv, keyVersion } = args;
  const managedReason = args.managedReason ?? null;
  await recordProjectAuditEvent(db, {
    projectId,
    actor: args.actor,
    action: 'secret_set',
    details: secretAuditDetails(name, args.credential),
  });
  const [row] = await db
    .insert(projectSecrets)
    .values({
      id: generateId('psc'),
      project_id: projectId,
      name,
      ciphertext,
      iv,
      key_version: keyVersion,
      managed_reason: managedReason,
    })
    .onConflictDoUpdate({
      target: [projectSecrets.project_id, projectSecrets.name],
      set: {
        ciphertext,
        iv,
        key_version: keyVersion,
        managed_reason: managedReason,
        updated_at: sql`now()`,
      },
    })
    .returning();
  return row;
}

/** Delete a project secret and record who deleted it in the project's history. */
export async function deleteProjectSecret(
  db: Db,
  args: Readonly<{
    projectId: string;
    name: string;
    actor: ProjectAuditActor;
    credential?: ProjectAuditCredential;
  }>,
): Promise<void> {
  const { projectId, name } = args;
  await recordProjectAuditEvent(db, {
    projectId,
    actor: args.actor,
    action: 'secret_deleted',
    details: secretAuditDetails(name, args.credential),
  });
  await db
    .delete(projectSecrets)
    .where(and(eq(projectSecrets.project_id, projectId), eq(projectSecrets.name, name)));
}

// --- Database credentials ---

/** Write the project's database URL and record who set it, never the URL itself. */
export async function upsertProjectDatabaseUrl(
  db: Db,
  projectId: string,
  ciphertext: string,
  iv: string,
  keyVersion: string,
  actor: ProjectAuditActor,
): Promise<ProjectDatabaseCredentials> {
  await recordProjectAuditEvent(db, { projectId, actor, action: 'database_url_set' });
  const [row] = await db
    .insert(projectDatabaseCredentials)
    .values({ project_id: projectId, ciphertext, iv, key_version: keyVersion })
    .onConflictDoUpdate({
      target: projectDatabaseCredentials.project_id,
      set: {
        ciphertext,
        iv,
        key_version: keyVersion,
        updated_at: sql`now()`,
      },
    })
    .returning();
  return row;
}

export async function getProjectDatabaseUrl(
  db: Db,
  projectId: string,
): Promise<ProjectDatabaseCredentials | null> {
  const [row] = await db
    .select()
    .from(projectDatabaseCredentials)
    .where(eq(projectDatabaseCredentials.project_id, projectId))
    .limit(1);
  return row ?? null;
}
