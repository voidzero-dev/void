import {
  companyLoginsWithoutMembership,
  isPlatformSignupAllowed,
  parsePlatformAccessProtection,
  parsePlatformAdmissionPolicy,
} from '@void/platform';
import type { PlatformAccessProtection, PlatformAdmissionPolicy } from '@void/platform';
import { and, eq, isNull, ne } from 'drizzle-orm';
import { createOAuthAccount, createUser, getUserByEmail } from '../db.ts';
import type { Db } from '../db.ts';
import type { ApiEnv } from '../env.ts';
import { getDefaultPlan, lockPlanCatalog } from '../plans.ts';
import {
  platformCompanyIdentities,
  platformLoginIdentities,
  platformLoginTests,
  projectDeployCredentials,
  users,
} from '../schema.ts';
import { getAllowlist } from '../signup-allowlist.ts';
import { isAdminSuspended } from '../suspension.ts';
import type { User } from '../types.ts';
import {
  AdministratorLoginRequiredError,
  AuthenticationConfigurationError,
  lockAuthSettings,
  loginIdentityIssuer,
  readAuthSettings,
  readEnabledLoginConnections,
  readLoginConnection,
  readLoginRevision,
} from './configuration.ts';
import { loginRestrictionFailure } from './login-failure.ts';
import type { PlatformOidcIdentity } from './oidc.ts';
import { updateUserRevokingInheritedDestinations } from './profile.ts';
import { createHumanSession, revokeUserSessions } from './sessions.ts';
import type { CompanyIdentity, PlatformHumanSession } from './sessions.ts';

/** Link the independently verified company identity, never infer it from a GitHub email. */
export async function bindCompanyIdentity(
  db: Db,
  userId: string,
  identity: CompanyIdentity,
): Promise<void> {
  const [subjectOwner] = await db
    .select()
    .from(platformCompanyIdentities)
    .where(
      and(
        eq(platformCompanyIdentities.issuer, identity.issuer),
        eq(platformCompanyIdentities.subject, identity.subject),
      ),
    );
  const [userIdentity] = await db
    .select()
    .from(platformCompanyIdentities)
    .where(
      and(
        eq(platformCompanyIdentities.issuer, identity.issuer),
        eq(platformCompanyIdentities.user_id, userId),
      ),
    );
  if (
    (subjectOwner && subjectOwner.user_id !== userId) ||
    (userIdentity && userIdentity.subject !== identity.subject)
  ) {
    throw new AuthenticationConfigurationError(
      'This company identity is already bound to another account. Use account recovery to change it.',
      'identity_conflict',
    );
  }
  if (!subjectOwner) {
    await db
      .insert(platformCompanyIdentities)
      .values({ user_id: userId, issuer: identity.issuer, subject: identity.subject });
  }
}

type SignupAllowlist = Awaited<ReturnType<typeof getAllowlist>>;

/**
 * Whether a signup grant still admits an existing account: through the login in use, the account's
 * verified email or GitHub login, or the subject of any login linked to it.
 */
function accountGranted(
  allowlist: SignupAllowlist,
  user: Pick<User, 'provider' | 'login' | 'email'>,
  current: Parameters<typeof isPlatformSignupAllowed>[0] | null,
  linked: ReadonlyArray<{ connection_id: string; subject: string }>,
): boolean {
  return [
    ...(current ? [current] : []),
    {
      provider: user.provider,
      login: user.login,
      email: user.email,
      connectionId: '',
      subject: '',
    },
    ...linked.map((login) => ({
      provider: '',
      login: '',
      email: null,
      connectionId: login.connection_id,
      subject: login.subject,
    })),
  ].some((candidate) => isPlatformSignupAllowed(candidate, allowlist));
}

/** The `users.provider` value of an account that joined through this login method. */
function joiningProvider(connection: { id: string; kind: string }): string {
  return connection.kind === 'github' || connection.kind === 'google'
    ? connection.kind
    : `oidc:${connection.id}`;
}

/** What admission reads: the stored policy and grants, or what a change would leave. */
export type AdmissionState = Readonly<{
  admission: PlatformAdmissionPolicy;
  protection: PlatformAccessProtection | null;
  allowlist: SignupAllowlist;
}>;

/** Null before authentication settings exist; sign-in then never re-checks admission. */
export async function readAdmissionState(
  db: Db,
  env: Pick<ApiEnv['Bindings'], 'ROUTING'>,
): Promise<AdmissionState | null> {
  const [settings, allowlist] = await Promise.all([
    readAuthSettings(db),
    getAllowlist(env.ROUTING),
  ]);
  return settings
    ? {
        admission: parsePlatformAdmissionPolicy(settings.admission),
        protection: settings.protection ? parsePlatformAccessProtection(settings.protection) : null,
        allowlist,
      }
    : null;
}

const REFUSED_ACCOUNTS_SHOWN = 100;

/** Accounts admission will refuse at their next sign-in; `accounts` holds the first 100 by login. */
export type RefusedAccounts = Readonly<{
  total: number;
  accounts: ReadonlyArray<Readonly<{ id: string; login: string; email: string | null }>>;
}>;

/**
 * Accounts `proposed` refuses at their next sign-in, whichever login they use, and when `current` is
 * given, only those it still admits. An account that a trusted company login or Access company
 * signup could admit is not listed, because only the groups, domain or Access identity presented at
 * sign-in decide it. Reads every non-administrator account and linked login once.
 */
export async function accountsRefusedAtNextSignIn(
  db: Db,
  proposed: AdmissionState,
  current?: AdmissionState,
): Promise<RefusedAccounts> {
  if (proposed.admission.mode === 'public') {
    return { total: 0, accounts: [] };
  }
  const [accounts, logins, companyMembers, connections] = await Promise.all([
    db
      .select({
        id: users.id,
        login: users.login,
        email: users.email,
        provider: users.provider,
        provider_id: users.provider_id,
        suspended_reason: users.suspended_reason,
      })
      .from(users)
      .where(ne(users.role, 'admin'))
      .orderBy(users.login),
    db
      .select({
        user_id: platformLoginIdentities.user_id,
        connection_id: platformLoginIdentities.connection_id,
        subject: platformLoginIdentities.subject,
      })
      .from(platformLoginIdentities),
    db.select({ user_id: platformCompanyIdentities.user_id }).from(platformCompanyIdentities),
    readEnabledLoginConnections(db),
  ]);
  const linked = new Map<string, Array<(typeof logins)[number]>>();
  for (const login of logins) {
    linked.set(login.user_id, [...(linked.get(login.user_id) ?? []), login]);
  }
  const members = new Set(companyMembers.map((member) => member.user_id));
  const configurations = connections.map((connection) => connection.configuration);
  // The same decision sign-in makes, without the login in use or the identity it presents.
  const mayAdmit = (state: AdmissionState, account: (typeof accounts)[number]): boolean => {
    const { admission, protection } = state;
    const accountLogins = linked.get(account.id) ?? [];
    if (
      admission.mode === 'public' ||
      accountGranted(state.allowlist, account, null, accountLogins)
    ) {
      return true;
    }
    if (admission.mode !== 'company') {
      return false;
    }
    if (admission.access && protection && members.has(account.id)) {
      return true;
    }
    const unadmitted = new Set(
      companyLoginsWithoutMembership(admission, configurations, protection).map(({ id }) => id),
    );
    return accountLogins.some((login) => {
      const connection = configurations.find(({ id }) => id === login.connection_id);
      return (
        !!connection &&
        admission.connections.includes(connection.id) &&
        (!unadmitted.has(connection.id) ||
          (account.provider === joiningProvider(connection) &&
            account.provider_id === login.subject))
      );
    });
  };
  const refused = accounts.filter(
    (account) =>
      !isAdminSuspended(account.suspended_reason) &&
      !mayAdmit(proposed, account) &&
      (!current || mayAdmit(current, account)),
  );
  return {
    total: refused.length,
    accounts: refused
      .slice(0, REFUSED_ACCOUNTS_SHOWN)
      .map(({ id, login, email }) => ({ id, login, email })),
  };
}

/** A refused account keeps nothing: its sessions end, and so do the CI credentials it issued. */
async function revokeRefusedAccount(db: Db, userId: string): Promise<void> {
  await revokeUserSessions(db, userId);
  await db
    .update(projectDeployCredentials)
    .set({ revoked_at: new Date().toISOString() })
    .where(
      and(
        eq(projectDeployCredentials.issued_by, userId),
        isNull(projectDeployCredentials.revoked_at),
      ),
    );
}

/**
 * Only invoke with a freshly verified external identity and browser-bound login attempt. Decides
 * admission, then starts the session in the same transaction, so a concurrent refusal cannot be
 * outlived by a session it did not see.
 */
export async function resolvePlatformLogin(
  db: Db,
  env: Pick<ApiEnv['Bindings'], 'JWT_SECRET' | 'PLATFORM_INSTALLATION_ID' | 'ROUTING'>,
  attempt: {
    connectionId: string;
    revision: number;
    generation: number;
    audience: 'api' | 'admin';
  },
  identity: PlatformOidcIdentity,
  companyIdentity?: CompanyIdentity,
): Promise<{ user: User; created: boolean; token: string; session: PlatformHumanSession }> {
  // Read before taking the settings lock; KV is not part of the transaction anyway.
  const allowlist = await getAllowlist(env.ROUTING);
  const result = await db.transaction(async (transaction) => {
    await lockPlanCatalog(transaction);
    const settings = await lockAuthSettings(transaction);
    const connection = await readLoginConnection(transaction, attempt.connectionId);
    if (
      !settings ||
      !connection?.enabled ||
      connection.active_revision !== attempt.revision ||
      connection.generation !== attempt.generation
    ) {
      throw new AuthenticationConfigurationError(
        'The login method changed. Start a new login.',
        'login_changed',
        401,
      );
    }
    const revision = await readLoginRevision(transaction, connection.id, attempt.revision);
    if (
      !revision ||
      identity.issuer !== loginIdentityIssuer(revision.configuration) ||
      !identity.subject
    ) {
      throw new AuthenticationConfigurationError(
        'The login identity does not match this connection.',
        'invalid_identity',
        401,
      );
    }
    if (
      settings.protection &&
      (!companyIdentity || companyIdentity.issuer !== settings.protection.teamDomain)
    ) {
      throw new AuthenticationConfigurationError(
        'A verified company identity is required.',
        'company_identity_required',
        403,
      );
    }
    const [existing] = await transaction
      .select({ user: users })
      .from(platformLoginIdentities)
      .innerJoin(users, eq(users.id, platformLoginIdentities.user_id))
      .where(
        and(
          eq(platformLoginIdentities.connection_id, connection.id),
          eq(platformLoginIdentities.issuer, identity.issuer),
          eq(platformLoginIdentities.subject, identity.subject),
        ),
      );
    let user = existing?.user;
    if (attempt.audience === 'admin' && user?.role !== 'admin') {
      throw new AdministratorLoginRequiredError();
    }
    let created = false;
    const primaryProvider = joiningProvider(connection);
    // The login method's own group or Workspace domain rule; failing it also ends its trust.
    const restriction = loginRestrictionFailure(revision.configuration, identity);
    const admission = parsePlatformAdmissionPolicy(settings.admission);
    const trusted =
      !restriction && admission.mode === 'company' && admission.connections.includes(connection.id);
    // A policy saved before the membership rule may trust a login that cannot admit anyone.
    const unadmitted =
      companyLoginsWithoutMembership(admission, [revision.configuration], settings.protection)
        .length > 0;
    const current = {
      provider: connection.kind,
      login: identity.login,
      email: identity.emailVerified ? identity.email : null,
      connectionId: connection.id,
      subject: identity.subject,
    };
    const policyAdmits = (trustedLogin: boolean) =>
      admission.mode === 'public' ||
      (admission.mode === 'company' &&
        (trustedLogin || (admission.access && !!settings.protection && !!companyIdentity)));
    if (user) {
      // Decision 6: an account that joined through a group-less login an older policy trusts keeps
      // signing in through that login until an administrator fixes the policy.
      const joinedHere = user.provider === primaryProvider && user.provider_id === identity.subject;
      const admitted =
        user.role === 'admin' ||
        policyAdmits(trusted && (!unadmitted || joinedHere)) ||
        accountGranted(
          allowlist,
          user,
          current,
          await transaction
            .select()
            .from(platformLoginIdentities)
            .where(eq(platformLoginIdentities.user_id, user.id)),
        );
      if (!admitted) {
        await revokeRefusedAccount(transaction, user.id);
        return {
          refused:
            restriction ??
            new AuthenticationConfigurationError(
              'This account is no longer approved to use the platform. Ask an administrator for access.',
              'admission_revoked',
              403,
            ),
        };
      }
      if (restriction) {
        // Another grant still admits the account; only this login method refuses it.
        throw restriction;
      }
    } else {
      if (restriction) {
        throw restriction;
      }
      // Matching email is not proof of control of an existing platform account.
      if (
        identity.emailVerified &&
        identity.email &&
        (await getUserByEmail(transaction, identity.email))
      ) {
        throw new AuthenticationConfigurationError(
          'Sign in with your existing method to link this login.',
          'identity_link_required',
        );
      }
      if (!policyAdmits(trusted && !unadmitted) && !isPlatformSignupAllowed(current, allowlist)) {
        throw new AuthenticationConfigurationError(
          unadmitted
            ? `Company signup through ${revision.configuration.label} needs a required group. An administrator can add one in its settings under Authentication.`
            : 'This identity is not approved to join the platform.',
          'signup_restricted',
          403,
        );
      }
      user = await createUser(
        transaction,
        primaryProvider,
        identity.subject,
        identity.login,
        identity.emailVerified ? identity.email : null,
        'user',
        (await getDefaultPlan(transaction, env.PLATFORM_INSTALLATION_ID ? 'custom' : 'free')).id,
      );
      await transaction.insert(platformLoginIdentities).values({
        id: crypto.randomUUID(),
        user_id: user.id,
        connection_id: connection.id,
        issuer: identity.issuer,
        subject: identity.subject,
      });
      if (connection.kind === 'github' || connection.kind === 'google') {
        await createOAuthAccount(transaction, user.id, connection.kind, identity.subject);
      }
      created = true;
    }
    if (isAdminSuspended(user.suspended_reason)) {
      throw new AuthenticationConfigurationError(
        'This account is suspended.',
        'account_suspended',
        403,
      );
    }
    if (settings.protection && companyIdentity) {
      await bindCompanyIdentity(transaction, user.id, companyIdentity);
    }
    await transaction
      .update(platformLoginIdentities)
      .set({ last_authenticated_at: new Date().toISOString() })
      .where(
        and(
          eq(platformLoginIdentities.user_id, user.id),
          eq(platformLoginIdentities.connection_id, connection.id),
        ),
      );
    await transaction.insert(platformLoginTests).values({
      id: crypto.randomUUID(),
      user_id: user.id,
      connection_id: connection.id,
      revision: attempt.revision,
      issuer: identity.issuer,
      subject: identity.subject,
      login: identity.login,
      expires_at: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
    });
    const { token, session } = await createHumanSession(transaction, env.JWT_SECRET, {
      userId: user.id,
      connectionId: connection.id,
      revision: attempt.revision,
      generation: attempt.generation,
      audience: attempt.audience,
      companyIdentity,
    });
    return { refused: null, user, created, primaryProvider, token, session };
  });
  if (result.refused) {
    // Thrown after the transaction commits, so the revocation stays.
    throw result.refused;
  }
  if (
    !result.created &&
    identity.emailVerified &&
    result.user.provider === result.primaryProvider
  ) {
    await updateUserRevokingInheritedDestinations(
      db,
      result.user.id,
      identity.login,
      result.user.email,
      identity.email,
    );
  }
  return {
    user: result.user,
    created: result.created,
    token: result.token,
    session: result.session,
  };
}
