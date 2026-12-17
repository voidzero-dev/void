import {
  parsePlatformAccessProtection,
  parsePlatformAdmissionPolicy,
  validatePlatformAdmissionPolicy,
} from '@void/platform';
import type {
  PlatformAccessProtection,
  PlatformAdmissionPolicy,
  PlatformAdmissionSettings,
  PlatformLoginConfiguration,
} from '@void/platform';
import { and, eq, gt, isNull, ne, sql } from 'drizzle-orm';
import { createOAuthAccount, getUserByOAuthAccount } from '../db.ts';
import type { Db } from '../db.ts';
import {
  oauthAccounts,
  operatorSessions,
  platformAuthSettings,
  platformHumanSessions,
  platformLoginConnections,
  platformLoginIdentities,
  platformLoginTests,
  users,
} from '../schema.ts';
import { isAdminSuspended } from '../suspension.ts';
import {
  AuthenticationConfigurationError,
  guardAuthenticationLifecycleMutation,
  lockAuthSettings,
  readEnabledLoginConnections,
  readLoginConnection,
  readLoginRevision,
} from './configuration.ts';
import { accountsRefusedAtNextSignIn } from './identities.ts';
import type { AdmissionState, SignupReview } from './identities.ts';
import {
  revokeConnectionSessions,
  SESSION_SECONDS_MAX,
  SESSION_SECONDS_MIN,
  validateHumanSession,
} from './sessions.ts';
import type { CompanyIdentity } from './sessions.ts';

export type AuthenticationActor = Readonly<{
  userId: string;
  sessionId: string;
  audience: 'api' | 'admin';
  companyIdentity?: CompanyIdentity;
}>;

export async function updateAuthenticationAdmission(
  db: Db,
  actor: AuthenticationActor,
  input: {
    revision: number;
    admission: unknown;
    review?: SignupReview & Pick<AdmissionState, 'allowlist'>;
  },
  dryRun = false,
): Promise<void> {
  await db.transaction(async (transaction) => {
    await guardAuthenticationLifecycleMutation(transaction);
    const settings = await lockAuthSettings(transaction);
    await requireActor(transaction, actor, true);
    if (!settings || settings.revision !== input.revision) {
      throw new AuthenticationConfigurationError(
        'Authentication settings changed. Reload before changing signup.',
        'revision_conflict',
      );
    }
    const enabled = (await readEnabledLoginConnections(transaction)).map(
      (row) => row.configuration,
    );
    const current = storedAdmission(settings, enabled);
    const admission = validateAdmission(input.admission, enabled, current.protection, current);
    if (!dryRun) {
      // Sign-in takes this same settings lock. Nobody can join between the check and the write.
      if (input.review) {
        const state = {
          admission: current.policy,
          protection: current.protection,
          configurations: enabled,
          allowlist: input.review.allowlist,
        };
        await input.review.check(
          await accountsRefusedAtNextSignIn(transaction, { ...state, admission }, state, Infinity),
        );
      }
      await transaction
        .update(platformAuthSettings)
        .set({ admission, revision: sql`${platformAuthSettings.revision} + 1` })
        .where(eq(platformAuthSettings.singleton, true));
    }
  });
}

/** Applies to sessions started afterwards; existing sessions keep their expiry. */
export async function updateAuthenticationSessionLifetime(
  db: Db,
  actor: AuthenticationActor,
  input: { revision: number; sessionSeconds: unknown },
  dryRun = false,
): Promise<number> {
  const seconds = input.sessionSeconds;
  if (
    typeof seconds !== 'number' ||
    !Number.isSafeInteger(seconds) ||
    seconds < SESSION_SECONDS_MIN ||
    seconds > SESSION_SECONDS_MAX
  ) {
    throw new AuthenticationConfigurationError(
      'The session lifetime must be from 5 minutes to 30 days.',
      'invalid_argument',
      400,
    );
  }
  await db.transaction(async (transaction) => {
    await guardAuthenticationLifecycleMutation(transaction);
    const settings = await lockAuthSettings(transaction);
    await requireActor(transaction, actor, true);
    if (!settings || settings.revision !== input.revision) {
      throw new AuthenticationConfigurationError(
        'Authentication settings changed. Reload before changing the session lifetime.',
        'revision_conflict',
      );
    }
    if (!dryRun) {
      await transaction
        .update(platformAuthSettings)
        .set({ session_seconds: seconds, revision: sql`${platformAuthSettings.revision} + 1` })
        .where(eq(platformAuthSettings.singleton, true));
    }
  });
  return seconds;
}

/**
 * Check a signup policy against the login methods and protection a change would leave, compared
 * with what is stored (see `validatePlatformAdmissionPolicy`). Failures name what the administrator
 * must fix, so they are invalid input rather than server errors.
 */
export function validateAdmission(
  admission: unknown,
  connections: ReadonlyArray<PlatformLoginConfiguration>,
  protection: PlatformAccessProtection | null,
  stored: PlatformAdmissionSettings | null,
): PlatformAdmissionPolicy {
  try {
    const policy = parsePlatformAdmissionPolicy(admission);
    validatePlatformAdmissionPolicy(policy, connections, protection, stored);
    return policy;
  } catch (error) {
    throw new AuthenticationConfigurationError(
      error instanceof Error ? error.message : 'Invalid signup policy.',
      'invalid_argument',
      400,
    );
  }
}

/** The stored admission settings, with the login configurations they apply to. */
export function storedAdmission(
  settings: { admission: unknown; protection: unknown },
  connections: ReadonlyArray<PlatformLoginConfiguration>,
): PlatformAdmissionSettings {
  return {
    policy: parsePlatformAdmissionPolicy(settings.admission),
    connections,
    protection: parsePlatformAccessProtection(settings.protection),
  };
}

async function requireActor(db: Db, actor: AuthenticationActor, admin: boolean): Promise<void> {
  if (
    !actor.sessionId ||
    !(await validateHumanSession(
      db,
      {
        sub: actor.userId,
        aud: actor.audience,
        sid: actor.sessionId,
      },
      actor.companyIdentity,
    ))
  ) {
    throw new AuthenticationConfigurationError(
      'Sign in again before changing authentication settings.',
      'reauthentication_required',
      401,
    );
  }
  const [user] = await db.select().from(users).where(eq(users.id, actor.userId));
  if (!user || isAdminSuspended(user.suspended_reason) || (admin && user.role !== 'admin')) {
    throw new AuthenticationConfigurationError(
      'An active administrator is required.',
      'forbidden',
      403,
    );
  }
}

async function freshTest(
  db: Db,
  actor: AuthenticationActor,
  testId: string,
  id: string,
  revision: number,
) {
  const [test] = await db
    .select()
    .from(platformLoginTests)
    .where(
      and(
        eq(platformLoginTests.id, testId),
        eq(platformLoginTests.user_id, actor.userId),
        eq(platformLoginTests.connection_id, id),
        eq(platformLoginTests.revision, revision),
        gt(platformLoginTests.expires_at, new Date().toISOString()),
      ),
    );
  if (!test) {
    throw new AuthenticationConfigurationError(
      'Test this exact login configuration again before enabling or linking it.',
      'login_test_required',
    );
  }
  return test;
}

async function hasVerifiedAlternative(
  db: Db,
  actor: AuthenticationActor,
  excludedId: string,
): Promise<boolean> {
  const verified = await db
    .select({ id: platformLoginIdentities.id })
    .from(platformLoginIdentities)
    .innerJoin(
      platformLoginConnections,
      eq(platformLoginConnections.id, platformLoginIdentities.connection_id),
    )
    .innerJoin(
      platformLoginTests,
      and(
        eq(platformLoginTests.connection_id, platformLoginConnections.id),
        eq(platformLoginTests.revision, platformLoginConnections.active_revision),
        eq(platformLoginTests.user_id, platformLoginIdentities.user_id),
        eq(platformLoginTests.issuer, platformLoginIdentities.issuer),
        eq(platformLoginTests.subject, platformLoginIdentities.subject),
      ),
    )
    .where(
      and(
        eq(platformLoginIdentities.user_id, actor.userId),
        ne(platformLoginConnections.id, excludedId),
        eq(platformLoginConnections.enabled, true),
        gt(platformLoginTests.expires_at, new Date().toISOString()),
      ),
    )
    .limit(1);
  return verified.length > 0;
}

/** Linking requires a fresh login to the existing account, not merely possession of a token. */
export async function requireRecentAuthentication(
  db: Db,
  actor: AuthenticationActor,
): Promise<void> {
  await requireActor(db, actor, false);
  const [session] = await db
    .select()
    .from(platformHumanSessions)
    .where(
      and(
        eq(platformHumanSessions.id, actor.sessionId),
        eq(platformHumanSessions.user_id, actor.userId),
        gt(platformHumanSessions.created_at, new Date(Date.now() - 600_000).toISOString()),
      ),
    );
  if (!session) {
    throw new AuthenticationConfigurationError(
      'Sign in to your existing account again before linking another login method.',
      'reauthentication_required',
      401,
    );
  }
}

/** Explicitly confirmed linking; a successful provider test alone never merges accounts. */
export async function linkTestedIdentity(
  db: Db,
  actor: AuthenticationActor,
  input: {
    connectionId: string;
    revision: number;
    testId: string;
    activeOnly?: boolean;
  },
  dryRun = false,
): Promise<void> {
  await db.transaction(async (transaction) => {
    await guardAuthenticationLifecycleMutation(transaction);
    await lockAuthSettings(transaction);
    await requireRecentAuthentication(transaction, actor);
    const connection = await readLoginConnection(transaction, input.connectionId);
    if (
      !connection ||
      (input.activeOnly
        ? !connection.enabled || connection.active_revision !== input.revision
        : connection.revision !== input.revision)
    ) {
      throw new AuthenticationConfigurationError(
        'Login settings changed. Reload before linking.',
        'revision_conflict',
      );
    }
    const test = await freshTest(transaction, actor, input.testId, connection.id, input.revision);
    const [subjectOwner] = await transaction
      .select()
      .from(platformLoginIdentities)
      .where(
        and(
          eq(platformLoginIdentities.connection_id, connection.id),
          eq(platformLoginIdentities.issuer, test.issuer),
          eq(platformLoginIdentities.subject, test.subject),
        ),
      );
    const [userIdentity] = await transaction
      .select()
      .from(platformLoginIdentities)
      .where(
        and(
          eq(platformLoginIdentities.connection_id, connection.id),
          eq(platformLoginIdentities.user_id, actor.userId),
        ),
      );
    if (
      (subjectOwner && subjectOwner.user_id !== actor.userId) ||
      (userIdentity &&
        (userIdentity.issuer !== test.issuer || userIdentity.subject !== test.subject))
    ) {
      throw new AuthenticationConfigurationError(
        'This login identity is already linked to another account.',
        'identity_conflict',
      );
    }
    if (!subjectOwner) {
      if (connection.kind === 'github' || connection.kind === 'google') {
        const existing = await getUserByOAuthAccount(transaction, connection.kind, test.subject);
        const [previous] = await transaction
          .select()
          .from(oauthAccounts)
          .where(
            and(
              eq(oauthAccounts.user_id, actor.userId),
              eq(oauthAccounts.provider, connection.kind),
            ),
          );
        if (
          (existing && existing.id !== actor.userId) ||
          (previous && previous.provider_id !== test.subject)
        ) {
          throw new AuthenticationConfigurationError(
            'This provider is already linked to a different identity.',
            'identity_conflict',
          );
        }
        if (!existing && !dryRun) {
          await createOAuthAccount(transaction, actor.userId, connection.kind, test.subject);
        }
      }
      if (dryRun) {
        return;
      }
      await transaction.insert(platformLoginIdentities).values({
        id: crypto.randomUUID(),
        user_id: actor.userId,
        connection_id: connection.id,
        issuer: test.issuer,
        subject: test.subject,
        login: test.login || null,
      });
    }
  });
}

export async function enableLoginConnection(
  db: Db,
  actor: AuthenticationActor,
  input: {
    connectionId: string;
    revision: number;
    testId: string;
  },
  dryRun = false,
): Promise<void> {
  await db.transaction(async (transaction) => {
    await guardAuthenticationLifecycleMutation(transaction);
    const settings = await lockAuthSettings(transaction);
    await requireActor(transaction, actor, true);
    const connection = await readLoginConnection(transaction, input.connectionId);
    if (!settings || !connection || connection.revision !== input.revision) {
      throw new AuthenticationConfigurationError(
        'Login settings changed. Reload before enabling.',
        'revision_conflict',
      );
    }
    if (connection.enabled && connection.active_revision === connection.revision) {
      return;
    }
    const test = await freshTest(
      transaction,
      actor,
      input.testId,
      connection.id,
      connection.revision,
    );
    const revision = await readLoginRevision(transaction, connection.id, connection.revision);
    if (!revision) {
      throw new AuthenticationConfigurationError('Missing tested configuration.');
    }
    const enabled = await readEnabledLoginConnections(transaction);
    const alternative = enabled.filter((row) => row.connection.id !== connection.id);
    if (alternative.length >= 32) {
      throw new AuthenticationConfigurationError(
        'A platform supports at most 32 enabled login methods.',
        'login_method_limit',
      );
    }
    if (connection.enabled && !(await hasVerifiedAlternative(transaction, actor, connection.id))) {
      const [linked] = await transaction
        .select()
        .from(platformLoginIdentities)
        .where(
          and(
            eq(platformLoginIdentities.user_id, actor.userId),
            eq(platformLoginIdentities.connection_id, connection.id),
            eq(platformLoginIdentities.issuer, test.issuer),
            eq(platformLoginIdentities.subject, test.subject),
          ),
        );
      if (!linked) {
        throw new AuthenticationConfigurationError(
          'Link your tested identity before replacing the last login method.',
          'last_admin_login',
        );
      }
    }
    validateAdmission(
      settings.admission,
      [...alternative.map((row) => row.configuration), revision.configuration],
      parsePlatformAccessProtection(settings.protection),
      storedAdmission(
        settings,
        enabled.map((row) => row.configuration),
      ),
    );
    if (dryRun) {
      return;
    }
    await revokeConnectionSessions(transaction, connection.id);
    await transaction
      .update(platformLoginConnections)
      .set({ enabled: true, active_revision: connection.revision })
      .where(eq(platformLoginConnections.id, connection.id));
    await transaction
      .update(platformAuthSettings)
      .set({ revision: sql`${platformAuthSettings.revision} + 1`, sessions_required: true });
    await transaction.delete(operatorSessions).where(isNull(operatorSessions.human_session_id));
  });
}

export async function disableLoginConnection(
  db: Db,
  actor: AuthenticationActor,
  input: {
    connectionId: string;
    revision: number;
  },
  dryRun = false,
): Promise<void> {
  await db.transaction(async (transaction) => {
    await guardAuthenticationLifecycleMutation(transaction);
    const settings = await lockAuthSettings(transaction);
    await requireActor(transaction, actor, true);
    const connection = await readLoginConnection(transaction, input.connectionId);
    if (!settings || !connection || connection.revision !== input.revision) {
      throw new AuthenticationConfigurationError(
        'Login settings changed. Reload before disabling.',
        'revision_conflict',
      );
    }
    if (!connection.enabled) {
      return;
    }
    const enabled = await readEnabledLoginConnections(transaction);
    const remaining = enabled.filter((row) => row.connection.id !== connection.id);
    if (remaining.length === 0) {
      throw new AuthenticationConfigurationError(
        'The last login method cannot be disabled.',
        'last_login_method',
      );
    }
    if (!(await hasVerifiedAlternative(transaction, actor, connection.id))) {
      throw new AuthenticationConfigurationError(
        'Sign in or test a linked alternative login method before disabling this one.',
        'alternative_login_required',
      );
    }
    validateAdmission(
      settings.admission,
      remaining.map((row) => row.configuration),
      parsePlatformAccessProtection(settings.protection),
      storedAdmission(
        settings,
        enabled.map((row) => row.configuration),
      ),
    );
    if (dryRun) {
      return;
    }
    await transaction
      .update(platformLoginConnections)
      .set({ enabled: false })
      .where(eq(platformLoginConnections.id, connection.id));
    await revokeConnectionSessions(transaction, connection.id);
    await transaction
      .update(platformAuthSettings)
      .set({ revision: sql`${platformAuthSettings.revision} + 1`, sessions_required: true });
    await transaction.delete(operatorSessions).where(isNull(operatorSessions.human_session_id));
  });
}
