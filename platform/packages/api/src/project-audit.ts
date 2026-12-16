import { count, desc, eq, sql } from 'drizzle-orm';
import type { DbOrTx } from './db.ts';
import { generateId } from './id.ts';
import { projectAuditEvents, projects } from './schema.ts';
import type { SecurityPublicRequestState } from './security/schema.ts';
import type { ProjectMemberRole } from './types.ts';

const PROJECT_AUDIT_ACTIONS = [
  // Team
  'invited',
  'invitation_resent',
  'member_added',
  'accepted',
  'declined',
  'invitation_revoked',
  'role_changed',
  'member_removed',
  'left',
  'owner_changed',
  // Settings
  'secret_set',
  'secret_deleted',
  'database_url_set',
  // Security
  'cap_changed',
  'public_requested',
  'public_held',
  'public_passed',
  'public_canceled',
  'scan_bypassed',
  /** Zero Trust protection turned on or off; the admin dashboard flags frequent changes. */
  'protection_on',
  'protection_off',
  // Lifecycle
  'project_deleted',
] as const;
export type ProjectAuditAction = (typeof PROJECT_AUDIT_ACTIONS)[number];

/** A project CI credential, named in an audit entry when a change was made with it. */
export type ProjectAuditCredential = Readonly<{ id: string; name: string }>;

/** Who made a change: a project member, an installation administrator, or the platform itself. */
export type ProjectAuditActor = Readonly<{
  kind: 'user' | 'installation_admin' | 'system';
  userId: string | null;
  /** The actor's project role when they acted, when known. */
  role: string | null;
  /** The CI credential the user's change came through. Stored in the entry's details. */
  credential?: ProjectAuditCredential;
}>;

/** What changed, by action. Never holds a secret value. */
export type ProjectAuditDetails = Readonly<{
  /** The secret's name, for `secret_set` and `secret_deleted`. */
  secret?: string;
  previousRole?: ProjectMemberRole;
  newRole?: ProjectMemberRole;
  /** For `owner_changed`: the owner before the transfer; the new owner is the subject. */
  previousOwnerUserId?: string;
  /** For `cap_changed`: the project's own cap or the administrator's ceiling, in cents. */
  capKind?: 'own' | 'ceiling';
  oldCents?: number | null;
  newCents?: number | null;
  /** For public-request events: the request and the state it moved to. */
  requestId?: string;
  requestState?: SecurityPublicRequestState;
  /** The CI credential the change came through, when it was not a signed-in session. */
  credential?: ProjectAuditCredential;
}>;

export type ProjectAuditEvent = Readonly<{
  projectId: string;
  actor: ProjectAuditActor;
  action: ProjectAuditAction;
  subjectUserId?: string | null;
  details?: ProjectAuditDetails;
}>;

/** A change the platform made on its own, such as generating a managed secret. */
export const SYSTEM_ACTOR: ProjectAuditActor = { kind: 'system', userId: null, role: null };

/** A change an installation administrator made through the operator API or admin dashboard. */
export function installationAdminActor(userId: string | null): ProjectAuditActor {
  return { kind: 'installation_admin', userId, role: null };
}

/**
 * A change made by a user: signed in, or through a CI credential they issued,
 * which the entry then names.
 */
export function userActor(
  userId: string,
  role: string | null = null,
  credential?: ProjectAuditCredential,
): ProjectAuditActor {
  return credential ? { kind: 'user', userId, role, credential } : { kind: 'user', userId, role };
}

/**
 * Record a change in the project's audit log, in the caller's transaction so the
 * event commits with the change. The slug is copied from the project row now,
 * so the event still names the project after it is deleted.
 */
export async function recordProjectAuditEvent(db: DbOrTx, event: ProjectAuditEvent): Promise<void> {
  const details = event.actor.credential
    ? { ...event.details, credential: event.actor.credential }
    : (event.details ?? {});
  await db.execute(sql`
    INSERT INTO ${projectAuditEvents} (
      id, project_id, project_slug, actor_kind, actor_user_id, actor_role,
      action, subject_user_id, details
    )
    SELECT ${generateId('pau')}, ${projects.id}, ${projects.slug}, ${event.actor.kind},
      ${event.actor.userId}, ${event.actor.role}, ${event.action},
      ${event.subjectUserId ?? null}, ${JSON.stringify(details)}::jsonb
    FROM ${projects}
    WHERE ${projects.id} = ${event.projectId}`);
}

/**
 * One page of a project's audit log, newest first. Works for a deleted project,
 * whose events outlive its row.
 */
export async function readProjectAuditLog(
  db: DbOrTx,
  projectId: string,
  page: Readonly<{ page: number; limit: number; offset: number }>,
) {
  const where = eq(projectAuditEvents.project_id, projectId);
  const [entries, totals] = await Promise.all([
    db
      .select()
      .from(projectAuditEvents)
      .where(where)
      .orderBy(desc(projectAuditEvents.created_at), desc(projectAuditEvents.id))
      .limit(page.limit)
      .offset(page.offset),
    db.select({ total: count() }).from(projectAuditEvents).where(where),
  ]);
  const total = totals[0]?.total ?? 0;
  return {
    entries,
    page: page.page,
    limit: page.limit,
    total,
    totalPages: Math.max(1, Math.ceil(total / page.limit)),
  };
}
