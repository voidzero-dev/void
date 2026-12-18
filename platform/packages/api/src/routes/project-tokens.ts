import { and, desc, eq, isNull } from 'drizzle-orm';
import { Hono } from 'hono';
import type { Context } from 'hono';
import { apiError, apiErrorSentence } from '../api-error.ts';
import {
  issueProjectCredential,
  PROJECT_CREDENTIAL_MAX_DAYS,
} from '../auth/project-credentials.ts';
import { getProject } from '../db.ts';
import type { DbOrTx } from '../db.ts';
import type { ApiEnv } from '../env.ts';
import { PROJECT_PERMISSION_MESSAGES } from '../project-access.ts';
import { projectCredentials, projects } from '../schema.ts';
import type { Project } from '../types.ts';

const app = new Hono<ApiEnv>();

function parseExpiryDays(value: unknown): number {
  const days = value === undefined ? 30 : value;
  if (!Number.isInteger(days) || Number(days) < 1 || Number(days) > PROJECT_CREDENTIAL_MAX_DAYS) {
    throw new Error(`expiresInDays must be an integer from 1 to ${PROJECT_CREDENTIAL_MAX_DAYS}`);
  }
  return Number(days);
}

function parseName(value: unknown): string {
  const name = typeof value === 'string' ? value.trim() : 'CI deploy';
  // eslint-disable-next-line no-control-regex -- Names are shown in terminals and must exclude control characters.
  if (!name || name.length > 80 || /[\u0000-\u001f\u007f]/.test(name)) {
    throw new Error('name must contain 1 to 80 printable characters');
  }
  return name;
}

async function ownedProject(context: Context<ApiEnv>): Promise<Project | 'forbidden' | null> {
  const projectId = context.req.param('projectId');
  if (!projectId) {
    return null;
  }
  const project = await getProject(context.get('db'), projectId);
  if (!project) {
    return null;
  }
  if (project.user_id !== context.get('user').id) {
    return 'forbidden';
  }
  return project;
}

async function lockOwnedProject(
  db: DbOrTx,
  projectId: string,
  userId: string,
): Promise<Project | 'forbidden' | null> {
  const [project] = await db
    .select()
    .from(projects)
    .where(eq(projects.id, projectId))
    .for('update')
    .limit(1);
  if (!project) {
    return null;
  }
  if (project.user_id !== userId) {
    return 'forbidden';
  }
  return project;
}

function projectNotFound(context: Context<ApiEnv>) {
  return apiError(context, 404, 'project_not_found', PROJECT_PERMISSION_MESSAGES['not-found']);
}

function tokensForbidden(context: Context<ApiEnv>) {
  return apiError(context, 403, 'forbidden', PROJECT_PERMISSION_MESSAGES.tokens);
}

function projectDeleting(context: Context<ApiEnv>) {
  return apiError(
    context,
    409,
    'project_deleting',
    'This project is being deleted. Wait for deletion to finish and select another project.',
  );
}

function credentialNotFound(context: Context<ApiEnv>) {
  return apiError(
    context,
    404,
    'project_credential_not_found',
    'This active deploy token could not be found. Refresh the token list; it may have been revoked or renewed.',
  );
}

/** `parseName` and `parseExpiryDays` throw an Error whose message says what to fix. */
function invalidTokenRequest(context: Context<ApiEnv>, error: unknown) {
  return apiError(
    context,
    400,
    'invalid_request',
    apiErrorSentence(error instanceof Error ? error.message : 'invalid request'),
  );
}

function publicCredential(row: typeof projectCredentials.$inferSelect) {
  return {
    id: row.id,
    name: row.name,
    scopes: row.scopes,
    createdAt: new Date(row.created_at).toISOString(),
    expiresAt: new Date(row.expires_at).toISOString(),
    revokedAt: row.revoked_at === null ? null : new Date(row.revoked_at).toISOString(),
  };
}

app.get('/:projectId/tokens', async (context) => {
  const project = await ownedProject(context);
  if (project === 'forbidden') {
    return tokensForbidden(context);
  }
  if (!project) {
    return projectNotFound(context);
  }
  const rows = await context
    .get('db')
    .select()
    .from(projectCredentials)
    .where(and(eq(projectCredentials.project_id, project.id), eq(projectCredentials.kind, 'ci')))
    .orderBy(desc(projectCredentials.created_at))
    .limit(100);
  return context.json(rows.map(publicCredential));
});

app.post('/:projectId/tokens', async (context) => {
  const projectId = context.req.param('projectId');
  const body = await context.req
    .json<{ name?: unknown; expiresInDays?: unknown }>()
    .catch<{ name?: unknown; expiresInDays?: unknown }>(() => ({}));
  let name: string;
  let days: number;
  try {
    name = parseName(body.name);
    days = parseExpiryDays(body.expiresInDays);
  } catch (error) {
    return invalidTokenRequest(context, error);
  }
  const expiresAt = new Date(Date.now() + days * 24 * 60 * 60 * 1000);
  const user = context.get('user');
  let token = '';
  const row = await context.get('db').transaction(async (tx) => {
    const project = await lockOwnedProject(tx, projectId, user.id);
    if (typeof project === 'string' || !project) {
      return project;
    }
    if (project.status === 'deleting') {
      return 'project-deleting' as const;
    }
    const issued = await issueProjectCredential(tx, {
      projectId: project.id,
      issuedBy: user.id,
      binding: { kind: 'ci', name },
      expiresAt,
    });
    token = issued.token;
    return issued.credential;
  });
  if (row === 'forbidden') {
    return tokensForbidden(context);
  }
  if (row === 'project-deleting') {
    return projectDeleting(context);
  }
  if (!row) {
    return projectNotFound(context);
  }
  return context.json({ ...publicCredential(row), token }, 201);
});

app.post('/:projectId/tokens/:credentialId/renew', async (context) => {
  const projectId = context.req.param('projectId');
  const body = await context.req
    .json<{ expiresInDays?: unknown }>()
    .catch<{ expiresInDays?: unknown }>(() => ({}));
  let days: number;
  try {
    days = parseExpiryDays(body.expiresInDays);
  } catch (error) {
    return invalidTokenRequest(context, error);
  }
  const user = context.get('user');
  const expiresAt = new Date(Date.now() + days * 24 * 60 * 60 * 1000);
  let token = '';
  const result = await context.get('db').transaction(async (transaction) => {
    const project = await lockOwnedProject(transaction, projectId, user.id);
    if (project === 'forbidden') {
      return project;
    }
    if (!project) {
      return 'project-not-found' as const;
    }
    if (project.status === 'deleting') {
      return 'project-deleting' as const;
    }
    const [current] = await transaction
      .select()
      .from(projectCredentials)
      .where(
        and(
          eq(projectCredentials.id, context.req.param('credentialId')),
          eq(projectCredentials.project_id, project.id),
          eq(projectCredentials.kind, 'ci'),
          isNull(projectCredentials.revoked_at),
        ),
      )
      .for('update');
    if (!current) {
      return null;
    }
    await transaction
      .update(projectCredentials)
      .set({ revoked_at: new Date().toISOString() })
      .where(eq(projectCredentials.id, current.id));
    // A renewal keeps the credential's name and scopes.
    const issued = await issueProjectCredential(transaction, {
      projectId: project.id,
      issuedBy: user.id,
      binding: { kind: 'ci', name: current.name ?? 'CI deploy' },
      scopes: current.scopes,
      expiresAt,
    });
    token = issued.token;
    return issued.credential;
  });
  if (result === 'project-not-found') {
    return projectNotFound(context);
  }
  if (result === 'forbidden') {
    return tokensForbidden(context);
  }
  if (result === 'project-deleting') {
    return projectDeleting(context);
  }
  if (!result) {
    return credentialNotFound(context);
  }
  return context.json({ ...publicCredential(result), token });
});

app.delete('/:projectId/tokens/:credentialId', async (context) => {
  const projectId = context.req.param('projectId');
  const user = context.get('user');
  const row = await context.get('db').transaction(async (tx) => {
    const project = await lockOwnedProject(tx, projectId, user.id);
    if (typeof project === 'string') {
      return project;
    }
    if (!project) {
      return 'project-not-found' as const;
    }
    const [revoked] = await tx
      .update(projectCredentials)
      .set({ revoked_at: new Date().toISOString() })
      .where(
        and(
          eq(projectCredentials.id, context.req.param('credentialId')),
          eq(projectCredentials.project_id, project.id),
          eq(projectCredentials.kind, 'ci'),
          isNull(projectCredentials.revoked_at),
        ),
      )
      .returning();
    return revoked ?? null;
  });
  if (row === 'project-not-found') {
    return projectNotFound(context);
  }
  if (row === 'forbidden') {
    return tokensForbidden(context);
  }
  if (!row) {
    return credentialNotFound(context);
  }
  return context.json({ ok: true, id: row.id });
});

export default app;
