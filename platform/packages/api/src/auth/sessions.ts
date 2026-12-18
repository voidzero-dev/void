import { toBase64Url } from '@void/platform/platform-key';
import { and, eq, gt, isNull, or, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import type { Db } from '../db.ts';
import {
  platformHumanSessions,
  platformLoginConnections,
  platformLoginIdentities,
  platformLoginTests,
  users,
} from '../schema.ts';
import { isAdminSuspended } from '../suspension.ts';
import {
  AdministratorLoginRequiredError,
  AuthenticationConfigurationError,
  lockAuthSettings,
  readAuthSettings,
  readLoginConnection,
} from './configuration.ts';
import type { AuthSettings } from './configuration.ts';
import type { CompanyIdentity } from './identity-types.ts';
import { hashLoginProof } from './proofs.ts';
export type { CompanyIdentity } from './identity-types.ts';
export type PlatformHumanSession = typeof platformHumanSessions.$inferSelect;

/** A session row read with its account and login connection. */
export type HumanSessionSnapshot = Readonly<{
  session: PlatformHumanSession;
  user: typeof users.$inferSelect;
  connection: typeof platformLoginConnections.$inferSelect;
}>;

/** Prefix of every session bearer, so a leaked one is recognizable and never mistaken for another kind. */
export const SESSION_BEARER_PREFIX = 'void_s_';

/** A new bearer: the prefix and 32 random bytes, base64url. Only its hash is stored. */
export async function newBearer(prefix: string): Promise<{ token: string; hash: string }> {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const token = prefix + toBase64Url(bytes);
  return { token, hash: await hashLoginProof(token) };
}

/** Which session a validation names; `sid` is the session row. */
export type HumanSessionClaim = Readonly<{
  sub: string;
  aud: PlatformHumanSession['audience'];
  sid?: string | undefined;
}>;

/** The range `platform_auth_settings.session_seconds` accepts. */
export const SESSION_SECONDS_MIN = 300;
export const SESSION_SECONDS_MAX = 30 * 24 * 60 * 60;

/**
 * Called only after authenticating and linking the external identity. The session has no bearer
 * until `issueSessionToken`: admin logins issue it at once, CLI and dashboard logins when their
 * auth code is redeemed.
 */
export async function createHumanSession(
  db: Db,
  input: {
    userId: string;
    connectionId: string;
    revision: number;
    generation: number;
    audience: 'api' | 'admin';
    companyIdentity?: CompanyIdentity;
  },
): Promise<{ session: PlatformHumanSession }> {
  return db.transaction(async (transaction) => {
    const settings = await lockAuthSettings(transaction);
    const connection = await readLoginConnection(transaction, input.connectionId);
    if (
      !settings ||
      !connection?.enabled ||
      connection.active_revision !== input.revision ||
      connection.generation !== input.generation
    ) {
      throw new AuthenticationConfigurationError(
        'The login method changed. Start a new login.',
        'login_changed',
        401,
      );
    }
    const [user] = await transaction.select().from(users).where(eq(users.id, input.userId));
    const [identity] = await transaction
      .select()
      .from(platformLoginIdentities)
      .where(
        and(
          eq(platformLoginIdentities.user_id, input.userId),
          eq(platformLoginIdentities.connection_id, connection.id),
        ),
      );
    if (!user || !identity || isAdminSuspended(user.suspended_reason)) {
      throw new AuthenticationConfigurationError(
        'This identity cannot start a platform session.',
        'forbidden',
        403,
      );
    }
    if (input.audience === 'admin' && user.role !== 'admin') {
      throw new AdministratorLoginRequiredError();
    }
    if (
      settings.protection &&
      (!input.companyIdentity || input.companyIdentity.issuer !== settings.protection.teamDomain)
    ) {
      throw new AuthenticationConfigurationError(
        'A verified company identity is required.',
        'company_identity_required',
        403,
      );
    }
    const now = Math.floor(Date.now() / 1000);
    const id = crypto.randomUUID();
    const [session] = await transaction
      .insert(platformHumanSessions)
      .values({
        id,
        user_id: user.id,
        connection_id: connection.id,
        generation: connection.generation,
        audience: input.audience,
        expires_at: new Date((now + settings.session_seconds) * 1000).toISOString(),
        access_issuer: input.companyIdentity?.issuer ?? null,
        access_subject: input.companyIdentity?.subject ?? null,
        admin_session_generation: user.admin_session_generation,
      })
      .returning();
    return { session };
  });
}

/** Issue a session's bearer, once. `null` when it was already issued or the session is gone. */
export async function issueSessionToken(db: Db, sessionId: string): Promise<string | null> {
  const { token, hash } = await newBearer(SESSION_BEARER_PREFIX);
  const [issued] = await db
    .update(platformHumanSessions)
    .set({ token_hash: hash })
    .where(and(eq(platformHumanSessions.id, sessionId), isNull(platformHumanSessions.token_hash)))
    .returning({ id: platformHumanSessions.id });
  return issued ? token : null;
}

/**
 * Start a child of an `api` session: an operator session, or the account-link proof a browser keeps
 * after signing in. It never outlives its parent, and ends when the parent is revoked.
 */
export async function createChildSession(
  db: Db,
  parent: PlatformHumanSession,
  audience: 'operator' | 'link',
  seconds: number,
  adminSessionGeneration: string | null,
): Promise<{ token: string; session: PlatformHumanSession }> {
  const { token, hash } = await newBearer(SESSION_BEARER_PREFIX);
  const expiresAt = Math.min(Date.parse(parent.expires_at), Date.now() + seconds * 1000);
  const [session] = await db
    .insert(platformHumanSessions)
    .values({
      id: crypto.randomUUID(),
      user_id: parent.user_id,
      connection_id: parent.connection_id,
      generation: parent.generation,
      audience,
      token_hash: hash,
      parent_id: parent.id,
      // The parent's role grant, checked by the caller; a later role change ends the child.
      admin_session_generation: adminSessionGeneration,
      access_issuer: parent.access_issuer,
      access_subject: parent.access_subject,
      expires_at: new Date(expiresAt).toISOString(),
    })
    .returning();
  return { token, session };
}

/** Whether the named session is live: `sid` must name a row of this user and audience. */
export async function validateHumanSession(
  db: Db,
  payload: HumanSessionClaim,
  companyIdentity?: CompanyIdentity,
): Promise<boolean> {
  if (!payload.sid) {
    return false;
  }
  const { settings, row } = await readHumanSessionSnapshot(
    db,
    and(
      eq(platformHumanSessions.id, payload.sid),
      eq(platformHumanSessions.user_id, payload.sub),
      eq(platformHumanSessions.audience, payload.aud),
      eq(platformLoginConnections.enabled, true),
      eq(platformHumanSessions.generation, platformLoginConnections.generation),
      isNull(platformHumanSessions.revoked_at),
      gt(platformHumanSessions.expires_at, new Date().toISOString()),
    ),
  );
  return validHumanSessionSnapshot(payload, settings, row, companyIdentity);
}

/** A session that matches `condition`, with its account and login connection, and the settings that judge it. */
export async function readHumanSessionSnapshot(
  db: Db,
  condition: SQL | undefined,
): Promise<{ settings: AuthSettings | null; row: HumanSessionSnapshot | null }> {
  const sessionQuery = db
    .select({ session: platformHumanSessions, user: users, connection: platformLoginConnections })
    .from(platformHumanSessions)
    .innerJoin(
      platformLoginConnections,
      eq(platformLoginConnections.id, platformHumanSessions.connection_id),
    )
    .innerJoin(users, eq(users.id, platformHumanSessions.user_id))
    .where(condition);
  const [settings, [row]] = await Promise.all([readAuthSettings(db), sessionQuery]);
  return { settings, row: row ?? null };
}

/**
 * Validate an uncached database snapshot; shared by session and OAuth reads. A child session's
 * parent is validated separately, as an `api` session.
 */
export function validHumanSessionSnapshot(
  payload: HumanSessionClaim,
  settings: AuthSettings | null,
  row: HumanSessionSnapshot | null,
  companyIdentity?: CompanyIdentity,
): boolean {
  if (!payload.sid) {
    return false;
  }
  if (
    !row ||
    row.session.id !== payload.sid ||
    row.session.user_id !== payload.sub ||
    row.user.id !== payload.sub ||
    row.session.audience !== payload.aud ||
    !row.connection.enabled ||
    row.connection.id !== row.session.connection_id ||
    row.session.generation !== row.connection.generation ||
    row.session.revoked_at !== null ||
    Date.parse(row.session.expires_at) <= Date.now() ||
    isAdminSuspended(row.user.suspended_reason) ||
    ((payload.aud === 'admin' || payload.aud === 'operator') && row.user.role !== 'admin')
  ) {
    return false;
  }
  if (settings?.protection) {
    return (
      !!companyIdentity &&
      companyIdentity.issuer === settings.protection.teamDomain &&
      row.session.access_issuer === companyIdentity.issuer &&
      row.session.access_subject === companyIdentity.subject
    );
  }
  return true;
}

/** End one session. Its operator and account-link children end with it. */
export async function revokeHumanSession(db: Db, sessionId: string): Promise<void> {
  await db
    .update(platformHumanSessions)
    .set({ revoked_at: new Date().toISOString() })
    .where(
      and(
        or(eq(platformHumanSessions.id, sessionId), eq(platformHumanSessions.parent_id, sessionId)),
        isNull(platformHumanSessions.revoked_at),
      ),
    );
}

/** Ends every login session of the account, and with them its OAuth grants and operator sessions. */
export async function revokeUserSessions(db: Db, userId: string): Promise<void> {
  await db
    .update(platformHumanSessions)
    .set({ revoked_at: new Date().toISOString() })
    .where(
      and(eq(platformHumanSessions.user_id, userId), isNull(platformHumanSessions.revoked_at)),
    );
}

/** Call within the settings mutation transaction, after its lockout checks. */
export async function revokeConnectionSessions(db: Db, connectionId: string): Promise<void> {
  await db.delete(platformLoginTests).where(eq(platformLoginTests.connection_id, connectionId));
  await db
    .update(platformLoginConnections)
    .set({ generation: sql`${platformLoginConnections.generation} + 1` })
    .where(eq(platformLoginConnections.id, connectionId));
  await db
    .update(platformHumanSessions)
    .set({ revoked_at: new Date().toISOString() })
    .where(
      and(
        eq(platformHumanSessions.connection_id, connectionId),
        isNull(platformHumanSessions.revoked_at),
      ),
    );
}
