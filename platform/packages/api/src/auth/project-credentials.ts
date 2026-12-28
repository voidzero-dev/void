import { and, eq, inArray, lt, not } from 'drizzle-orm';
import { ACTIVE_BUILD_STATUSES } from '../build-status.ts';
import type { Db, DbOrTx } from '../db/client.ts';
import type { ApiEnv } from '../env.ts';
import {
  ProjectAccessDeniedError,
  ProjectNotFoundError,
  requireProjectCapability,
} from '../project-access.ts';
import { builds, projectCredentials, projects } from '../schema.ts';
import type { ProjectCredentialKind, ProjectCredentialScope } from '../schema.ts';
import { activeOAuthApproval, OAuthError } from './oauth.ts';
import { newBearer, validateHumanSession } from './sessions.ts';

export type ProjectCredential = typeof projectCredentials.$inferSelect;
export type { ProjectCredentialKind, ProjectCredentialScope } from '../schema.ts';

/** Prefix of every project credential bearer. */
export const CREDENTIAL_BEARER_PREFIX = 'void_p_';

/** Project tokens last at most this long. */
export const PROJECT_CREDENTIAL_MAX_DAYS = 90;

/** The project tokens an owner creates: `ci` deploys the project, `secrets` sets its secrets. */
export const PROJECT_TOKEN_KINDS = [
  'ci',
  'secrets',
] as const satisfies ReadonlyArray<ProjectCredentialKind>;
export type ProjectTokenKind = (typeof PROJECT_TOKEN_KINDS)[number];

/** What a credential's lifetime is bound to, besides its own expiry. */
export type ProjectCredentialBinding =
  | Readonly<{ kind: ProjectTokenKind; name: string }>
  | Readonly<{ kind: 'build'; buildId: string }>
  | Readonly<{ kind: 'prerender'; parentCredentialId: string }>
  | Readonly<{ kind: 'prerender'; sessionId: string }>
  | Readonly<{ kind: 'approval'; approvalId: string }>;

const KIND_SCOPES: Readonly<Record<ProjectCredentialKind, ReadonlyArray<ProjectCredentialScope>>> =
  {
    ci: ['deploy'],
    secrets: ['secrets'],
    build: ['deploy'],
    prerender: ['bindings'],
    approval: ['publish'],
  };

/** Mint a credential and return its bearer, which is shown once and stored only as a hash. */
export async function issueProjectCredential(
  db: DbOrTx,
  input: Readonly<{
    projectId: string;
    issuedBy: string;
    binding: ProjectCredentialBinding;
    expiresAt: Date;
    id?: string;
  }>,
): Promise<{ token: string; credential: ProjectCredential }> {
  const { token, hash } = await newBearer(CREDENTIAL_BEARER_PREFIX);
  const { binding } = input;
  const [credential] = await db
    .insert(projectCredentials)
    .values({
      id: input.id ?? crypto.randomUUID(),
      project_id: input.projectId,
      kind: binding.kind,
      scopes: [...KIND_SCOPES[binding.kind]],
      issued_by: input.issuedBy,
      name: 'name' in binding ? binding.name : null,
      token_hash: hash,
      build_id: binding.kind === 'build' ? binding.buildId : null,
      parent_credential_id:
        binding.kind === 'prerender' && 'parentCredentialId' in binding
          ? binding.parentCredentialId
          : null,
      session_id: binding.kind === 'prerender' && 'sessionId' in binding ? binding.sessionId : null,
      approval_id: binding.kind === 'approval' ? binding.approvalId : null,
      expires_at: input.expiresAt.toISOString(),
    })
    .returning();
  return { token, credential };
}

/**
 * Delete expired credentials that only machines saw. Every build and deploy mints one, so they would
 * otherwise grow without bound. Project tokens stay, so the token list still shows expired ones.
 */
export async function purgeExpiredProjectCredentials(db: Db): Promise<void> {
  await db
    .delete(projectCredentials)
    .where(
      and(
        not(inArray(projectCredentials.kind, PROJECT_TOKEN_KINDS)),
        lt(projectCredentials.expires_at, new Date().toISOString()),
      ),
    );
}

/** Why a credential no longer authenticates; each has its own message for the caller. */
export type ProjectCredentialEnd =
  | 'credential-ended'
  | 'secrets-token-ended'
  | 'build-inactive'
  | 'approval-inactive'
  | 'parent-inactive';

/**
 * Whether the credential and everything it is bound to are still live: a project token while its
 * issuer owns the project, a build credential while its build runs, an approval credential while
 * its approval and grant stand, and a prerender credential while its issuer can deploy and the
 * session or credential that minted it lives.
 */
export async function projectCredentialEnd(
  db: Db,
  credential: ProjectCredential,
  companyIdentity: ApiEnv['Variables']['companyIdentity'],
): Promise<ProjectCredentialEnd | null> {
  const ended = credential.kind === 'secrets' ? 'secrets-token-ended' : 'credential-ended';
  if (credential.revoked_at !== null || Date.parse(credential.expires_at) <= Date.now()) {
    return ended;
  }
  switch (credential.kind) {
    case 'ci':
    case 'secrets': {
      const [owned] = await db
        .select({ id: projects.id })
        .from(projects)
        .where(
          and(eq(projects.id, credential.project_id), eq(projects.user_id, credential.issued_by)),
        );
      return owned ? null : ended;
    }
    case 'build': {
      const [build] = await db
        .select({ status: builds.status, project: builds.project_id })
        .from(builds)
        .where(eq(builds.id, credential.build_id ?? ''));
      return build &&
        build.project === credential.project_id &&
        ACTIVE_BUILD_STATUSES.includes(build.status)
        ? null
        : 'build-inactive';
    }
    case 'approval': {
      try {
        const { approval } = await activeOAuthApproval(
          db,
          credential.approval_id ?? '',
          companyIdentity,
        );
        return approval.data.projectId === credential.project_id ? null : 'approval-inactive';
      } catch (error) {
        if (error instanceof OAuthError) {
          return 'approval-inactive';
        }
        throw error;
      }
    }
    case 'prerender': {
      // Proxy access is project data access: it ends when the issuer can no longer deploy, as
      // when a collaborator is removed, even while the parent lives on.
      if (!(await issuerCanDeploy(db, credential))) {
        return 'parent-inactive';
      }
      if (credential.session_id) {
        return (await validateHumanSession(
          db,
          { sub: credential.issued_by, aud: 'api', sid: credential.session_id },
          companyIdentity,
        ))
          ? null
          : 'parent-inactive';
      }
      const [parent] = await db
        .select()
        .from(projectCredentials)
        .where(eq(projectCredentials.id, credential.parent_credential_id ?? ''));
      return parent &&
        parent.project_id === credential.project_id &&
        (await projectCredentialEnd(db, parent, companyIdentity)) === null
        ? null
        : 'parent-inactive';
    }
  }
}

async function issuerCanDeploy(db: Db, credential: ProjectCredential): Promise<boolean> {
  try {
    const access = await requireProjectCapability(
      db,
      credential.project_id,
      credential.issued_by,
      'deploy',
    );
    return access.project.status !== 'deleting';
  } catch (error) {
    if (error instanceof ProjectNotFoundError || error instanceof ProjectAccessDeniedError) {
      return false;
    }
    throw error;
  }
}
