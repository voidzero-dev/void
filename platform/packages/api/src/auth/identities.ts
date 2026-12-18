import {
  companyLoginsWithoutMembership,
  isPlatformSignupAllowed,
  parsePlatformAccessProtection,
  parsePlatformAdmissionPolicy,
} from '@void/platform';
import type {
  PlatformAccessProtection,
  PlatformAdmissionPolicy,
  PlatformLoginConfiguration,
} from '@void/platform';
import { and, eq, isNull, ne, sql } from 'drizzle-orm';
import {
  backfillSeededUserProviderId,
  createOAuthAccount,
  createUser,
  getOAuthAccountIdForUser,
  getUserByEmail,
} from '../db.ts';
import type { Db } from '../db.ts';
import type { ApiEnv } from '../env.ts';
import { getDefaultPlan, initialPlanDefaultFor, lockPlanCatalog } from '../plans.ts';
import {
  platformCompanyIdentities,
  platformLoginIdentities,
  platformLoginTests,
  projectCredentials,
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

/** The `users.provider` value of an account that joined through this login method. */
function joiningProvider(connection: { id: string; kind: string }): string {
  return connection.kind === 'github' || connection.kind === 'google'
    ? connection.kind
    : `oidc:${connection.id}`;
}

/** What admission reads: the policy, grants and enabled login methods, as saved or as a change leaves them. */
export type AdmissionState = Readonly<{
  admission: PlatformAdmissionPolicy;
  protection: PlatformAccessProtection | null;
  allowlist: SignupAllowlist;
  configurations: ReadonlyArray<PlatformLoginConfiguration>;
}>;

/** Null before authentication settings exist; sign-in then never re-checks admission. */
export async function readAdmissionState(
  db: Db,
  env: Pick<ApiEnv['Bindings'], 'ROUTING'>,
  entries?: SignupAllowlist,
): Promise<AdmissionState | null> {
  const [settings, allowlist, connections] = await Promise.all([
    readAuthSettings(db),
    entries ?? getAllowlist(env.ROUTING),
    readEnabledLoginConnections(db),
  ]);
  return settings
    ? {
        admission: parsePlatformAdmissionPolicy(settings.admission),
        protection: settings.protection ? parsePlatformAccessProtection(settings.protection) : null,
        allowlist,
        configurations: connections.map((connection) => connection.configuration),
      }
    : null;
}

type AdmissionAccount = Pick<User, 'role' | 'provider' | 'provider_id' | 'login' | 'email'>;
type LinkedLogin = Readonly<{ connection_id: string; subject: string; login: string | null }>;

/**
 * How an account can be admitted at sign-in: through any of its logins, through only these trusted
 * company logins, each still subject to its groups or domain, or not at all.
 */
export type AccountAdmission =
  | Readonly<{ anyLogin: true }>
  | Readonly<{ anyLogin: false; companyLogins: ReadonlyArray<PlatformLoginConfiguration> }>
  | null;

/**
 * Decides admission for existing accounts under `state`. Sign-in and every preview decide with it,
 * so a preview names exactly the accounts sign-in will refuse, except those who left a company
 * login's groups or domain, which only the sign-in can see. Grants match what the account stores:
 * its email, its GitHub username or that of a linked GitHub login, and any linked login's subject.
 */
export function accountAdmissions(
  state: AdmissionState,
): (account: AdmissionAccount, linked: ReadonlyArray<LinkedLogin>) => AccountAdmission {
  const { admission, protection, allowlist, configurations } = state;
  // A policy saved before the membership rule may trust a login that cannot admit anyone.
  const unadmitted = new Set(
    companyLoginsWithoutMembership(admission, configurations, protection).map(({ id }) => id),
  );
  const trusted = configurations.filter(
    (connection) => admission.mode === 'company' && admission.connections.includes(connection.id),
  );
  return (account, linked) => {
    const granted = [
      { provider: account.provider, login: account.login, email: account.email },
      ...linked.map((login) => ({
        // GitHub's connection ID is its kind.
        provider: login.connection_id,
        login: login.login ?? '',
        email: null,
        connectionId: login.connection_id,
        subject: login.subject,
      })),
    ].some((candidate) =>
      isPlatformSignupAllowed({ connectionId: '', subject: '', ...candidate }, allowlist),
    );
    if (
      account.role === 'admin' ||
      admission.mode === 'public' ||
      granted ||
      // Protection puts an Access identity on every sign-in, which Access company signup admits.
      (admission.mode === 'company' && admission.access && !!protection)
    ) {
      return { anyLogin: true };
    }
    // Decision 6: an account that joined through a group-less login an older policy trusts keeps
    // signing in through that login until an administrator fixes the policy.
    const companyLogins = trusted.filter((connection) =>
      linked.some(
        (login) =>
          login.connection_id === connection.id &&
          (!unadmitted.has(connection.id) ||
            (account.provider === joiningProvider(connection) &&
              account.provider_id === login.subject)),
      ),
    );
    return companyLogins.length ? { anyLogin: false, companyLogins } : null;
  };
}

export const REFUSED_ACCOUNTS_SHOWN = 100;

export type SignupReview = {
  check: (refused: RefusedAccounts | undefined) => Promise<void>;
};

/** Accounts admission will refuse at their next sign-in; `accounts` defaults to the first 100 by login. */
export type RefusedAccounts = Readonly<{
  total: number;
  accounts: ReadonlyArray<Readonly<{ id: string; login: string; email: string | null }>>;
}>;

/**
 * Accounts `proposed` refuses at their next sign-in, whichever login they use, and when `current` is
 * given, only those it still admits. Reads every non-administrator account and linked login once.
 */
export async function accountsRefusedAtNextSignIn(
  db: Db,
  proposed: AdmissionState,
  current?: AdmissionState,
  limit = REFUSED_ACCOUNTS_SHOWN,
): Promise<RefusedAccounts> {
  if (proposed.admission.mode === 'public') {
    return { total: 0, accounts: [] };
  }
  const [accounts, logins] = await Promise.all([
    db
      .select({
        id: users.id,
        role: users.role,
        login: users.login,
        email: users.email,
        provider: users.provider,
        provider_id: users.provider_id,
        suspended_reason: users.suspended_reason,
      })
      .from(users)
      .where(ne(users.role, 'admin'))
      .orderBy(users.login, users.id),
    db
      .select({
        user_id: platformLoginIdentities.user_id,
        connection_id: platformLoginIdentities.connection_id,
        subject: platformLoginIdentities.subject,
        login: platformLoginIdentities.login,
      })
      .from(platformLoginIdentities),
  ]);
  const linked = new Map<string, Array<(typeof logins)[number]>>();
  for (const login of logins) {
    linked.set(login.user_id, [...(linked.get(login.user_id) ?? []), login]);
  }
  const admitProposed = accountAdmissions(proposed);
  const admitCurrent = current && accountAdmissions(current);
  const refused = accounts.filter(
    (account) =>
      !isAdminSuspended(account.suspended_reason) &&
      !admitProposed(account, linked.get(account.id) ?? []) &&
      (!admitCurrent || !!admitCurrent(account, linked.get(account.id) ?? [])),
  );
  return {
    total: refused.length,
    accounts: refused.slice(0, limit).map(({ id, login, email }) => ({ id, login, email })),
  };
}

/** A refused account keeps nothing: its sessions end, and so do the project credentials it issued. */
async function revokeRefusedAccount(db: Db, userId: string): Promise<void> {
  await revokeUserSessions(db, userId);
  await db
    .update(projectCredentials)
    .set({ revoked_at: new Date().toISOString() })
    .where(and(eq(projectCredentials.issued_by, userId), isNull(projectCredentials.revoked_at)));
}

/**
 * Only invoke with a freshly verified external identity and browser-bound login attempt. Decides
 * admission, then starts the session in the same transaction, so a concurrent refusal cannot be
 * outlived by a session it did not see.
 */
/**
 * An administrator account seeded by email that has never signed in, which the first sign-in
 * with a verified matching email claims. Logins before configurable authentication did
 * the same, so seeded administrators keep working after the import.
 */
async function seededAccount(
  db: Db,
  kind: PlatformLoginConfiguration['kind'],
  identity: PlatformOidcIdentity,
): Promise<User | null> {
  if (!identity.emailVerified || !identity.email || (kind !== 'github' && kind !== 'google')) {
    return null;
  }
  const account = await getUserByEmail(db, identity.email);
  if (
    !account ||
    account.role !== 'admin' ||
    account.provider !== kind ||
    account.admin_session_generation !== null ||
    (await getOAuthAccountIdForUser(db, account.id, kind)) !== null
  ) {
    return null;
  }
  const [linked] = await db
    .select({ id: platformLoginIdentities.id })
    .from(platformLoginIdentities)
    .where(eq(platformLoginIdentities.user_id, account.id))
    .limit(1);
  if (linked) {
    return null;
  }
  return backfillSeededUserProviderId(db, account.id, identity.subject);
}

/**
 * The installer names the owner's GitHub account, which becomes the first administrator without
 * opening signup. Only while the installation has no accounts at all.
 */
async function isBootstrapOwner(
  db: Db,
  env: Pick<ApiEnv['Bindings'], 'PLATFORM_INSTALLATION_ID' | 'PLATFORM_BOOTSTRAP_GITHUB_ID'>,
  kind: PlatformLoginConfiguration['kind'],
  identity: PlatformOidcIdentity,
): Promise<boolean> {
  if (
    !env.PLATFORM_INSTALLATION_ID ||
    kind !== 'github' ||
    !env.PLATFORM_BOOTSTRAP_GITHUB_ID ||
    identity.subject !== env.PLATFORM_BOOTSTRAP_GITHUB_ID
  ) {
    return false;
  }
  // Concurrent first logins see one winner; the loser finds the owner already exists.
  await db.execute(sql`LOCK TABLE ${users} IN SHARE ROW EXCLUSIVE MODE`);
  const [any] = await db.select({ id: users.id }).from(users).limit(1);
  return !any;
}

export async function resolvePlatformLogin(
  db: Db,
  env: Pick<
    ApiEnv['Bindings'],
    'PLATFORM_INSTALLATION_ID' | 'PLATFORM_BOOTSTRAP_GITHUB_ID' | 'ROUTING'
  >,
  attempt: {
    connectionId: string;
    revision: number;
    generation: number;
    audience: 'api' | 'admin';
  },
  identity: PlatformOidcIdentity,
  companyIdentity?: CompanyIdentity,
): Promise<{ user: User; created: boolean; session: PlatformHumanSession }> {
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
    if (user && attempt.audience === 'admin' && user.role !== 'admin') {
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
      const linked = (
        await transaction
          .select()
          .from(platformLoginIdentities)
          .where(eq(platformLoginIdentities.user_id, user.id))
      ).map((login) =>
        // Judge the username this sign-in just presented, not the one saved last time.
        login.connection_id === connection.id && login.subject === identity.subject
          ? { ...login, login: identity.login }
          : login,
      );
      const decision = accountAdmissions({
        admission,
        protection: settings.protection ? parsePlatformAccessProtection(settings.protection) : null,
        allowlist,
        configurations: (await readEnabledLoginConnections(transaction)).map(
          (enabled) => enabled.configuration,
        ),
      })(user, linked);
      const thisLogin =
        !!decision &&
        (decision.anyLogin || decision.companyLogins.some(({ id }) => id === connection.id));
      if (!thisLogin || restriction) {
        const others =
          decision && !decision.anyLogin
            ? decision.companyLogins.filter(({ id }) => id !== connection.id)
            : [];
        if (decision?.anyLogin || others.length) {
          // The account is still admitted; only this login can't vouch for it now.
          throw (
            restriction ??
            new AuthenticationConfigurationError(
              `This login no longer admits your account. Sign in with ${others.map(({ label }) => label).join(' or ')}.`,
              'admission_login_required',
              403,
            )
          );
        }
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
    } else {
      if (restriction) {
        throw restriction;
      }
      const seeded = await seededAccount(transaction, connection.kind, identity);
      if (seeded) {
        user = seeded;
      } else if (await isBootstrapOwner(transaction, env, connection.kind, identity)) {
        user = await createUser(
          transaction,
          primaryProvider,
          identity.subject,
          identity.login,
          identity.emailVerified ? identity.email : null,
          'admin',
          (await getDefaultPlan(transaction, initialPlanDefaultFor(env))).id,
        );
        created = true;
      } else if (attempt.audience === 'admin') {
        // The admin dashboard never creates an ordinary account.
        throw new AdministratorLoginRequiredError();
      }
    }
    if (!user) {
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
        (await getDefaultPlan(transaction, initialPlanDefaultFor(env))).id,
      );
      created = true;
    }
    if (!existing) {
      await transaction.insert(platformLoginIdentities).values({
        id: crypto.randomUUID(),
        user_id: user.id,
        connection_id: connection.id,
        issuer: identity.issuer,
        subject: identity.subject,
        login: identity.login,
      });
      if (connection.kind === 'github' || connection.kind === 'google') {
        await createOAuthAccount(transaction, user.id, connection.kind, identity.subject);
      }
    }
    if (attempt.audience === 'admin' && user.role !== 'admin') {
      throw new AdministratorLoginRequiredError();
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
      .set({ last_authenticated_at: new Date().toISOString(), login: identity.login })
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
    const { session } = await createHumanSession(transaction, {
      userId: user.id,
      connectionId: connection.id,
      revision: attempt.revision,
      generation: attempt.generation,
      audience: attempt.audience,
      companyIdentity,
    });
    return { refused: null, user, created, primaryProvider, session };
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
    session: result.session,
  };
}
