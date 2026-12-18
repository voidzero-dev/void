import { and, eq, isNull } from 'drizzle-orm';
import type { Db } from '../db/client.ts';
import type { ApiEnv } from '../env.ts';
import {
  platformHumanSessions,
  platformLoginConnections,
  projectCredentials,
  projectDeployCredentials,
  users,
} from '../schema.ts';
import { isAdminSuspended } from '../suspension.ts';
import type { User } from '../types.ts';
import { readAuthSettings } from './configuration.ts';
import { readLegacyBearer } from './legacy-jwt.ts';
import { CREDENTIAL_BEARER_PREFIX, projectCredentialEnd } from './project-credentials.ts';
import type { ProjectCredential, ProjectCredentialEnd } from './project-credentials.ts';
import { hashLoginProof } from './proofs.ts';
import {
  SESSION_BEARER_PREFIX,
  validateHumanSession,
  validHumanSessionSnapshot,
} from './sessions.ts';
import type { PlatformHumanSession } from './sessions.ts';

/** A person signed in through one session. */
export type SessionPrincipal = Readonly<{
  kind: 'session';
  session: PlatformHumanSession;
  user: User;
  /** The administrator role grant the session started under (a signed bearer carries its own). */
  adminSessionGeneration: string | null;
}>;

/** A machine acting for one project through one credential, as the user who issued it. */
export type CredentialPrincipal = Readonly<{
  kind: 'credential';
  credential: ProjectCredential;
  user: User;
}>;

export type PlatformPrincipal = SessionPrincipal | CredentialPrincipal;

/** Why a bearer was refused. `credential` ends carry their own reason. */
export type BearerRefusal =
  | Readonly<{ reason: 'invalid' | 'session-ended' | 'suspended' }>
  | Readonly<{ reason: ProjectCredentialEnd }>;

export type BearerAuthentication =
  | Readonly<{ principal: PlatformPrincipal }>
  | Readonly<{ refusal: BearerRefusal }>;

type BearerContext = Readonly<{
  root: string;
  companyIdentity: ApiEnv['Variables']['companyIdentity'];
}>;

const INVALID: BearerAuthentication = { refusal: { reason: 'invalid' } };
const SESSION_ENDED: BearerAuthentication = { refusal: { reason: 'session-ended' } };

/**
 * The one entry point for every bearer the platform accepts: a person's session (`void_s_`), a
 * project credential (`void_p_`), or an unexpired signed bearer from before opaque tokens. Every
 * bearer resolves to a database row checked on this request, so revocation applies at once.
 * Audience and route checks are the caller's.
 */
export async function authenticateBearer(
  db: Db,
  token: string,
  context: BearerContext,
): Promise<BearerAuthentication> {
  if (token.startsWith(SESSION_BEARER_PREFIX)) {
    return authenticateSession(db, { tokenHash: await hashLoginProof(token) }, context);
  }
  if (token.startsWith(CREDENTIAL_BEARER_PREFIX)) {
    return authenticateCredential(db, { tokenHash: await hashLoginProof(token) }, context);
  }
  const legacy = await readLegacyBearer(token, context.root);
  if (legacy?.kind === 'session') {
    return authenticateSession(db, { legacy }, context);
  }
  if (legacy?.kind === 'credential') {
    return authenticateCredential(db, { legacy }, context);
  }
  return INVALID;
}

async function authenticateSession(
  db: Db,
  lookup:
    | Readonly<{ tokenHash: string }>
    | Readonly<{
        legacy: {
          sub: string;
          sid: string;
          aud: 'api' | 'admin';
          adminSessionGeneration: string | null;
        };
      }>,
  { companyIdentity }: BearerContext,
): Promise<BearerAuthentication> {
  const sessionQuery = db
    .select({ session: platformHumanSessions, user: users, connection: platformLoginConnections })
    .from(platformHumanSessions)
    .innerJoin(
      platformLoginConnections,
      eq(platformLoginConnections.id, platformHumanSessions.connection_id),
    )
    .innerJoin(users, eq(users.id, platformHumanSessions.user_id))
    .where(
      'tokenHash' in lookup
        ? eq(platformHumanSessions.token_hash, lookup.tokenHash)
        : and(
            eq(platformHumanSessions.id, lookup.legacy.sid),
            eq(platformHumanSessions.user_id, lookup.legacy.sub),
            eq(platformHumanSessions.audience, lookup.legacy.aud),
            // A signed bearer can only name a session from before opaque bearers.
            isNull(platformHumanSessions.token_hash),
          ),
    );
  const [settings, [row]] = await Promise.all([readAuthSettings(db), sessionQuery]);
  if (!row) {
    return 'tokenHash' in lookup ? INVALID : SESSION_ENDED;
  }
  const { session, user } = row;
  const claim = { sub: user.id, aud: session.audience, sid: session.id };
  if (!validHumanSessionSnapshot(claim, settings, row, companyIdentity)) {
    return isAdminSuspended(user.suspended_reason)
      ? { refusal: { reason: 'suspended' } }
      : SESSION_ENDED;
  }
  if (
    session.parent_id !== null &&
    !(await validateHumanSession(
      db,
      { sub: user.id, aud: 'api', sid: session.parent_id },
      companyIdentity,
    ))
  ) {
    return SESSION_ENDED;
  }
  // A role change rotates the account's generation and ends its administrator sessions.
  const generation =
    'legacy' in lookup ? lookup.legacy.adminSessionGeneration : session.admin_session_generation;
  if (session.audience !== 'api' && generation !== user.admin_session_generation) {
    return SESSION_ENDED;
  }
  return { principal: { kind: 'session', session, user, adminSessionGeneration: generation } };
}

async function authenticateCredential(
  db: Db,
  lookup:
    | Readonly<{ tokenHash: string }>
    | Readonly<{ legacy: { sub: string; project: string; credential: string } }>,
  { companyIdentity }: BearerContext,
): Promise<BearerAuthentication> {
  const [row] = await db
    .select({
      credential: projectCredentials,
      user: users,
      previousRevokedAt: projectDeployCredentials.revoked_at,
    })
    .from(projectCredentials)
    .innerJoin(users, eq(users.id, projectCredentials.issued_by))
    // The previous runtime keeps revoking in its own table until the upgrade switches over, after
    // the migration copied it. Honour those revocations until that table is dropped.
    .leftJoin(projectDeployCredentials, eq(projectDeployCredentials.id, projectCredentials.id))
    .where(
      'tokenHash' in lookup
        ? eq(projectCredentials.token_hash, lookup.tokenHash)
        : and(
            eq(projectCredentials.id, lookup.legacy.credential),
            eq(projectCredentials.project_id, lookup.legacy.project),
            eq(projectCredentials.issued_by, lookup.legacy.sub),
            eq(projectCredentials.kind, 'ci'),
            isNull(projectCredentials.token_hash),
          ),
    );
  if (!row) {
    return 'tokenHash' in lookup ? INVALID : { refusal: { reason: 'credential-ended' } };
  }
  if (row.previousRevokedAt !== null) {
    return { refusal: { reason: 'credential-ended' } };
  }
  if (isAdminSuspended(row.user.suspended_reason)) {
    return { refusal: { reason: 'suspended' } };
  }
  const end = await projectCredentialEnd(db, row.credential, companyIdentity);
  if (end) {
    return { refusal: { reason: end } };
  }
  return { principal: { kind: 'credential', credential: row.credential, user: row.user } };
}
