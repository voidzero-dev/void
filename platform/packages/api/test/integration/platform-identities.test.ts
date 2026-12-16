import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vite-plus/test';
import {
  importLegacyAuthentication,
  stageLoginConfiguration,
} from '../../src/auth/configuration.ts';
import {
  accountsRefusedAtNextSignIn,
  readAdmissionState,
  resolvePlatformLogin,
} from '../../src/auth/identities.ts';
import { suspendUser } from '../../src/db.ts';
import {
  platformAuthSettings,
  platformCompanyIdentities,
  platformHumanSessions,
  platformLoginConnections,
  platformLoginIdentities,
  projectDeployCredentials,
  users,
} from '../../src/schema.ts';
import {
  clearTables,
  createTestProject,
  createTestUser,
  setupEnv,
  teardownEnv,
} from './helpers.ts';
import type { TestEnv } from './helpers.ts';

let env: TestEnv;
beforeAll(async () => {
  env = await setupEnv();
});
afterAll(teardownEnv);
beforeEach(async () => {
  await clearTables(env.db);
  await env.ROUTING.delete('signup:enabled');
  await env.ROUTING.delete('signup:allowlist');
});
const attempt = { connectionId: 'github', revision: 1, generation: 1, audience: 'api' as const };
const identity = {
  issuer: 'https://github.com',
  subject: 'new-user',
  login: 'person',
  email: 'personal@example.net',
  emailVerified: true,
  groups: [],
};
const company = { issuer: 'https://company.cloudflareaccess.com', subject: 'employee-123' };
const protection = {
  teamDomain: company.issuer,
  applications: [{ origin: 'https://api.example.com', audience: 'api-aud' }],
};

describe('platform company enrollment', () => {
  it('automatically creates an ordinary account for an Access-approved GitHub user without an invitation', async () => {
    const installed = { ...env, PLATFORM_INSTALLATION_ID: 'installation' };
    await importLegacyAuthentication(env.db, installed);
    await env.db
      .update(platformAuthSettings)
      .set({ protection, admission: { mode: 'company', access: true, connections: [] } });
    const result = await resolvePlatformLogin(env.db, installed, attempt, identity, company);
    expect(result.created).toBe(true);
    expect(result.user).toMatchObject({
      provider: 'github',
      provider_id: 'new-user',
      email: 'personal@example.net',
      role: 'user',
      plan: 'standard',
    });
    expect(await env.db.select().from(platformCompanyIdentities)).toMatchObject([
      { user_id: result.user.id, subject: 'employee-123' },
    ]);
    expect(
      (await resolvePlatformLogin(env.db, installed, attempt, identity, company)).user.id,
    ).toBe(result.user.id);
  });

  it('lets Access company signup admit through a group-less OIDC login an older policy trusts', async () => {
    await importLegacyAuthentication(env.db, env);
    const oidcIssuer = 'https://identity.example.com';
    await stageLoginConfiguration(
      env.db,
      env,
      { id: 'company', kind: 'oidc', label: 'Company SSO', clientId: 'client', issuer: oidcIssuer },
      'secret',
      null,
    );
    await env.db
      .update(platformLoginConnections)
      .set({ enabled: true, active_revision: 1 })
      .where(eq(platformLoginConnections.id, 'company'));
    const [connection] = await env.db
      .select()
      .from(platformLoginConnections)
      .where(eq(platformLoginConnections.id, 'company'));
    const oidcAttempt = { ...attempt, connectionId: 'company', generation: connection.generation };
    const oidcIdentity = { ...identity, issuer: oidcIssuer };

    await env.db.update(platformAuthSettings).set({
      protection,
      admission: { mode: 'company', access: true, connections: ['company'] },
    });
    expect(
      (await resolvePlatformLogin(env.db, env, oidcAttempt, oidcIdentity, company)).created,
    ).toBe(true);

    // Without Access company signup, the same login cannot admit anyone new.
    await env.db.update(platformAuthSettings).set({
      protection: null,
      admission: { mode: 'company', access: false, connections: ['company'] },
    });
    await expect(
      resolvePlatformLogin(env.db, env, oidcAttempt, {
        ...oidcIdentity,
        subject: 'another',
        email: 'another@example.net',
      }),
    ).rejects.toMatchObject({
      code: 'signup_restricted',
      message:
        'Company signup through Company SSO needs a required group. An administrator can add one in its settings under Authentication.',
    });
    // The account it already admitted keeps signing in until an administrator fixes the policy.
    expect((await resolvePlatformLogin(env.db, env, oidcAttempt, oidcIdentity)).created).toBe(
      false,
    );
  });

  it('rejects signup and existing login without the required company proof', async () => {
    await importLegacyAuthentication(env.db, env);
    const result = await resolvePlatformLogin(env.db, env, attempt, identity);
    await env.db
      .update(platformAuthSettings)
      .set({ protection, admission: { mode: 'company', access: true, connections: [] } });
    await expect(resolvePlatformLogin(env.db, env, attempt, identity)).rejects.toMatchObject({
      code: 'company_identity_required',
    });
    await expect(
      resolvePlatformLogin(env.db, env, attempt, { ...identity, subject: 'different' }),
    ).rejects.toMatchObject({ code: 'company_identity_required' });
    expect((await env.db.select().from(users)).map((user) => user.id)).toEqual([result.user.id]);
  });

  it('keeps restricted admission separate from provider configuration', async () => {
    await importLegacyAuthentication(env.db, { ...env, PLATFORM_INSTALLATION_ID: 'installation' });
    await expect(resolvePlatformLogin(env.db, env, attempt, identity)).rejects.toMatchObject({
      code: 'signup_restricted',
    });
    await env.ROUTING.put(
      'signup:allowlist',
      JSON.stringify([{ type: 'github', pattern: 'person' }]),
    );
    expect((await resolvePlatformLogin(env.db, env, attempt, identity)).user.role).toBe('user');
  });

  it('admits an individually invited verified email as an exception to company-only signup', async () => {
    await importLegacyAuthentication(env.db, env);
    await env.db
      .update(platformAuthSettings)
      .set({ admission: { mode: 'company', access: false, connections: ['google'] } });
    await env.ROUTING.put(
      'signup:allowlist',
      JSON.stringify([{ type: 'email', pattern: identity.email }]),
    );
    await expect(
      resolvePlatformLogin(env.db, env, attempt, {
        ...identity,
        subject: 'unverified',
        emailVerified: false,
      }),
    ).rejects.toMatchObject({ code: 'signup_restricted' });
    await expect(
      resolvePlatformLogin(env.db, env, attempt, {
        ...identity,
        subject: 'different-email',
        email: 'different@example.net',
      }),
    ).rejects.toMatchObject({ code: 'signup_restricted' });
    expect((await resolvePlatformLogin(env.db, env, attempt, identity)).user.email).toBe(
      identity.email,
    );
  });

  it('does not merge with an existing administrator based on a verified email', async () => {
    const admin = await createTestUser(env.db, 'admin', 'google', 'google-user', 'custom', 'admin');
    await env.db.update(users).set({ email: identity.email }).where(eq(users.id, admin.id));
    await importLegacyAuthentication(env.db, env);
    await expect(resolvePlatformLogin(env.db, env, attempt, identity)).rejects.toMatchObject({
      code: 'identity_link_required',
    });
    expect(await env.db.select().from(users)).toHaveLength(1);
  });

  it('prevents another company identity from taking over a linked GitHub account', async () => {
    await importLegacyAuthentication(env.db, env);
    await env.db.update(platformAuthSettings).set({ protection });
    const original = await resolvePlatformLogin(env.db, env, attempt, identity, company);
    await expect(
      resolvePlatformLogin(env.db, env, attempt, identity, {
        ...company,
        subject: 'other-employee',
      }),
    ).rejects.toMatchObject({ code: 'identity_conflict' });
    await expect(
      resolvePlatformLogin(
        env.db,
        env,
        attempt,
        { ...identity, subject: 'other-github', email: 'different@example.net' },
        company,
      ),
    ).rejects.toMatchObject({ code: 'identity_conflict' });
    expect((await env.db.select().from(users)).map((user) => user.id)).toEqual([original.user.id]);
  });

  it('rejects an in-flight login after connection disable or revision changes', async () => {
    await importLegacyAuthentication(env.db, env);
    await env.db
      .update(platformLoginConnections)
      .set({ enabled: false })
      .where(eq(platformLoginConnections.id, 'github'));
    await expect(resolvePlatformLogin(env.db, env, attempt, identity)).rejects.toMatchObject({
      code: 'login_changed',
    });
    expect(await env.db.select().from(users)).toHaveLength(0);
  });

  it('will not remove the last administrator with a usable login method', async () => {
    const reachable = await createTestUser(env.db, 'reachable', 'github', '123', 'custom', 'admin');
    await createTestUser(env.db, 'unreachable', 'google', '456', 'custom', 'admin');
    await importLegacyAuthentication(env.db, env);
    await env.db.update(platformAuthSettings).set({ sessions_required: true });
    await env.db
      .update(platformLoginConnections)
      .set({ enabled: false })
      .where(eq(platformLoginConnections.id, 'google'));
    await expect(suspendUser(env.db, reachable.id, 'admin_suspended')).rejects.toThrow(
      'last active administrator',
    );
  });
});

describe('platform admission re-check at login', () => {
  async function openSession(userId: string): Promise<string> {
    const id = crypto.randomUUID();
    await env.db.insert(platformHumanSessions).values({
      id,
      user_id: userId,
      connection_id: 'github',
      generation: 1,
      audience: 'api',
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    });
    return id;
  }
  async function revokedAt(id: string): Promise<string | null> {
    const [session] = await env.db
      .select()
      .from(platformHumanSessions)
      .where(eq(platformHumanSessions.id, id));
    return session.revoked_at;
  }
  function allow(entries: ReadonlyArray<object>): Promise<void> {
    return env.ROUTING.put('signup:allowlist', JSON.stringify(entries));
  }
  const oidcIdentity = {
    ...identity,
    issuer: 'https://identity.example.com',
    subject: 'sso-subject',
  };
  /** Enables a Company SSO login and links the account's identity at it, as account linking does. */
  async function linkCompanyLogin(userId: string, requiredGroups: Array<string> = []) {
    await stageLoginConfiguration(
      env.db,
      env,
      {
        id: 'company',
        kind: 'oidc',
        label: 'Company SSO',
        clientId: 'client',
        issuer: oidcIdentity.issuer,
        requiredGroups,
      },
      'secret',
      null,
    );
    await env.db
      .update(platformLoginConnections)
      .set({ enabled: true, active_revision: 1 })
      .where(eq(platformLoginConnections.id, 'company'));
    const [connection] = await env.db
      .select()
      .from(platformLoginConnections)
      .where(eq(platformLoginConnections.id, 'company'));
    await env.db.insert(platformLoginIdentities).values({
      id: crypto.randomUUID(),
      user_id: userId,
      connection_id: 'company',
      issuer: oidcIdentity.issuer,
      subject: oidcIdentity.subject,
    });
    return { ...attempt, connectionId: 'company', generation: connection.generation };
  }

  it('refuses an existing account whose grant was removed and revokes its sessions', async () => {
    await importLegacyAuthentication(env.db, { ...env, PLATFORM_INSTALLATION_ID: 'installation' });
    await allow([{ type: 'email', pattern: identity.email }]);
    const { user } = await resolvePlatformLogin(env.db, env, attempt, identity);
    const session = await openSession(user.id);
    const project = await createTestProject(env.db, user.id);
    await env.db.insert(projectDeployCredentials).values({
      id: 'ci-credential',
      project_id: project.id,
      issued_by: user.id,
      name: 'ci',
      expires_at: new Date(Date.now() + 86_400_000).toISOString(),
    });
    // The grant still exists, so the account stays admitted.
    expect((await resolvePlatformLogin(env.db, env, attempt, identity)).user.id).toBe(user.id);
    expect(await revokedAt(session)).toBeNull();

    await allow([]);
    await expect(resolvePlatformLogin(env.db, env, attempt, identity)).rejects.toMatchObject({
      code: 'admission_revoked',
      status: 403,
    });
    expect(await revokedAt(session)).not.toBeNull();
    const [credential] = await env.db.select().from(projectDeployCredentials);
    expect(credential.revoked_at).not.toBeNull();
  });

  it("admits through the account's GitHub login when it signs in with a linked login that proves no email", async () => {
    await importLegacyAuthentication(env.db, env);
    await env.db.update(platformAuthSettings).set({ admission: { mode: 'restricted' } });
    await allow([{ type: 'github', pattern: identity.login }]);
    const { user } = await resolvePlatformLogin(env.db, env, attempt, identity);
    const session = await openSession(user.id);
    const sso = await linkCompanyLogin(user.id);

    const login = await resolvePlatformLogin(env.db, env, sso, {
      ...oidcIdentity,
      login: 'sso-name',
      emailVerified: false,
    });
    expect(login.user.id).toBe(user.id);
    expect(await revokedAt(session)).toBeNull();
  });

  it('admits an invited account through its saved email when GitHub returns no verified email', async () => {
    await importLegacyAuthentication(env.db, env);
    await env.db.update(platformAuthSettings).set({ admission: { mode: 'restricted' } });
    await allow([{ type: 'email', pattern: identity.email }]);
    const { user } = await resolvePlatformLogin(env.db, env, attempt, identity);
    const session = await openSession(user.id);

    // GitHub's email lookup failed, so this sign-in carries no verified email.
    const login = await resolvePlatformLogin(env.db, env, attempt, {
      ...identity,
      email: null,
      emailVerified: false,
    });
    expect(login.user.id).toBe(user.id);
    expect(await revokedAt(session)).toBeNull();
  });

  it('refuses and revokes an account removed from the group its company login requires', async () => {
    await importLegacyAuthentication(env.db, env);
    const member = await createTestUser(env.db, 'member', 'github', 'member-subject');
    const sso = await linkCompanyLogin(member.id, ['engineering']);
    await env.db
      .update(platformAuthSettings)
      .set({ admission: { mode: 'company', access: false, connections: ['company'] } });
    const session = await openSession(member.id);
    const engineer = { ...oidcIdentity, groups: ['engineering'] };
    expect((await resolvePlatformLogin(env.db, env, sso, engineer)).user.id).toBe(member.id);
    expect(await revokedAt(session)).toBeNull();

    await expect(
      resolvePlatformLogin(env.db, env, sso, { ...engineer, groups: ['sales'] }),
    ).rejects.toMatchObject({ code: 'oidc_group_not_allowed' });
    expect(await revokedAt(session)).not.toBeNull();
  });

  it('keeps an account admitted by another grant when its company login refuses its groups', async () => {
    await importLegacyAuthentication(env.db, env);
    const member = await createTestUser(env.db, 'member', 'github', 'member-subject');
    const sso = await linkCompanyLogin(member.id, ['engineering']);
    await env.db
      .update(platformAuthSettings)
      .set({ admission: { mode: 'company', access: false, connections: ['company'] } });
    await allow([{ type: 'github', pattern: 'member' }]);
    const session = await openSession(member.id);

    await expect(
      resolvePlatformLogin(env.db, env, sso, { ...oidcIdentity, groups: ['sales'] }),
    ).rejects.toMatchObject({ code: 'oidc_group_not_allowed' });
    expect(await revokedAt(session)).toBeNull();
  });

  it('lists only accounts no company login, Access identity or grant could admit', async () => {
    await importLegacyAuthentication(env.db, env);
    const linkedOnly = await createTestUser(env.db, 'linked-only', 'github', 'linked-subject');
    await linkCompanyLogin(linkedOnly.id);
    const joined = await createTestUser(env.db, 'joined', 'oidc:company', 'joined-subject');
    await env.db.insert(platformLoginIdentities).values({
      id: crypto.randomUUID(),
      user_id: joined.id,
      connection_id: 'company',
      issuer: oidcIdentity.issuer,
      subject: 'joined-subject',
    });
    await createTestUser(env.db, 'granted', 'github', 'granted-subject');
    await createTestUser(env.db, 'admin', 'github', 'admin-subject', 'custom', 'admin');
    await allow([{ type: 'github', pattern: 'granted' }]);
    // Saved before company admission required OIDC groups: only the joining login stays trusted.
    await env.db
      .update(platformAuthSettings)
      .set({ admission: { mode: 'company', access: false, connections: ['company'] } });
    const state = (await readAdmissionState(env.db, env))!;
    const listed = await accountsRefusedAtNextSignIn(env.db, state);
    expect(listed.accounts.map((account) => account.login)).toEqual(['linked-only']);

    // With a required group, a trusted login may admit anyone linked to it; only sign-in can tell.
    await stageLoginConfiguration(
      env.db,
      env,
      {
        id: 'company',
        kind: 'oidc',
        label: 'Company SSO',
        clientId: 'client',
        issuer: oidcIdentity.issuer,
        requiredGroups: ['engineering'],
      },
      'secret',
      1,
    );
    await env.db
      .update(platformLoginConnections)
      .set({ active_revision: 2 })
      .where(eq(platformLoginConnections.id, 'company'));
    const grouped = (await readAdmissionState(env.db, env))!;
    expect((await accountsRefusedAtNextSignIn(env.db, grouped)).total).toBe(0);
    expect(
      await accountsRefusedAtNextSignIn(env.db, { ...grouped, admission: { mode: 'restricted' } }),
    ).toMatchObject({ total: 2, accounts: [{ login: 'joined' }, { login: 'linked-only' }] });
  });

  it('refuses only the login in use when a linked company login could still admit the account', async () => {
    await importLegacyAuthentication(env.db, env);
    const { user } = await resolvePlatformLogin(env.db, env, attempt, identity);
    const sso = await linkCompanyLogin(user.id, ['engineering']);
    await env.db
      .update(platformAuthSettings)
      .set({ admission: { mode: 'company', access: false, connections: ['company'] } });
    const session = await openSession(user.id);
    const state = (await readAdmissionState(env.db, env))!;
    expect((await accountsRefusedAtNextSignIn(env.db, state)).total).toBe(0);

    // GitHub no longer admits this account, but its company login still may: refuse, don't revoke.
    await expect(resolvePlatformLogin(env.db, env, attempt, identity)).rejects.toMatchObject({
      code: 'admission_login_required',
      message: 'This login no longer admits your account. Sign in with Company SSO.',
    });
    expect(await revokedAt(session)).toBeNull();
    expect(
      (await resolvePlatformLogin(env.db, env, sso, { ...oidcIdentity, groups: ['engineering'] }))
        .user.id,
    ).toBe(user.id);
  });

  it('lists nobody that Access company signup admits, with or without a bound Access identity', async () => {
    await importLegacyAuthentication(env.db, env);
    await createTestUser(env.db, 'before-protection', 'github', 'before-subject');
    await env.db
      .update(platformAuthSettings)
      .set({ protection, admission: { mode: 'company', access: true, connections: [] } });
    const state = (await readAdmissionState(env.db, env))!;
    expect((await accountsRefusedAtNextSignIn(env.db, state)).total).toBe(0);
    expect(
      (
        await accountsRefusedAtNextSignIn(env.db, {
          ...state,
          admission: { mode: 'company', access: false, connections: [] },
        })
      ).accounts,
    ).toMatchObject([{ login: 'before-protection' }]);
  });

  it('matches a GitHub grant against a linked GitHub login, whichever login the account joined with', async () => {
    await importLegacyAuthentication(env.db, env);
    await env.db.update(platformAuthSettings).set({ admission: { mode: 'restricted' } });
    const member = await createTestUser(env.db, 'sso-name', 'oidc:company', 'sso-subject');
    const sso = await linkCompanyLogin(member.id);
    // Linked before usernames were stored: the GitHub login has none until it is used.
    await env.db.insert(platformLoginIdentities).values({
      id: crypto.randomUUID(),
      user_id: member.id,
      connection_id: 'github',
      issuer: identity.issuer,
      subject: identity.subject,
    });
    await allow([{ type: 'github', pattern: identity.login }]);
    const state = (await readAdmissionState(env.db, env))!;
    expect((await accountsRefusedAtNextSignIn(env.db, state)).accounts).toMatchObject([
      { login: 'sso-name' },
    ]);

    expect((await resolvePlatformLogin(env.db, env, attempt, identity)).user.id).toBe(member.id);
    expect((await accountsRefusedAtNextSignIn(env.db, state)).total).toBe(0);
    const session = await openSession(member.id);
    expect((await resolvePlatformLogin(env.db, env, sso, oidcIdentity)).user.id).toBe(member.id);
    expect(await revokedAt(session)).toBeNull();
  });

  it('applies the group-less exception only to the login the account joined through', async () => {
    await importLegacyAuthentication(env.db, env);
    const member = await createTestUser(env.db, 'member', 'github', 'member-subject');
    const sso = await linkCompanyLogin(member.id);
    // Saved before company admission required OIDC groups; writes now refuse this policy.
    await env.db
      .update(platformAuthSettings)
      .set({ admission: { mode: 'company', access: false, connections: ['company'] } });
    const session = await openSession(member.id);

    await expect(resolvePlatformLogin(env.db, env, sso, oidcIdentity)).rejects.toMatchObject({
      code: 'admission_revoked',
    });
    expect(await revokedAt(session)).not.toBeNull();
  });

  it('re-checks company admission and keeps an identity grant for another linked login', async () => {
    await importLegacyAuthentication(env.db, env);
    await env.db
      .update(platformAuthSettings)
      .set({ protection, admission: { mode: 'company', access: true, connections: [] } });
    const { user } = await resolvePlatformLogin(env.db, env, attempt, identity, company);
    await env.db.update(platformAuthSettings).set({
      protection: null,
      admission: { mode: 'company', access: false, connections: ['google'] },
    });
    await env.db.insert(platformLoginIdentities).values({
      id: crypto.randomUUID(),
      user_id: user.id,
      connection_id: 'google',
      issuer: 'https://accounts.google.com',
      subject: 'google-subject',
    });
    await allow([{ type: 'identity', connectionId: 'google', subject: 'google-subject' }]);
    expect((await resolvePlatformLogin(env.db, env, attempt, identity)).user.id).toBe(user.id);

    await allow([]);
    await expect(resolvePlatformLogin(env.db, env, attempt, identity)).rejects.toMatchObject({
      code: 'admission_revoked',
    });
  });

  it('keeps administrators admitted, whom the admission policy never admitted', async () => {
    const admin = await createTestUser(
      env.db,
      'admin',
      'github',
      'admin-subject',
      'custom',
      'admin',
    );
    await importLegacyAuthentication(env.db, { ...env, PLATFORM_INSTALLATION_ID: 'installation' });
    const session = await openSession(admin.id);
    const login = await resolvePlatformLogin(
      env.db,
      env,
      { ...attempt, audience: 'admin' },
      { ...identity, subject: 'admin-subject', login: 'admin', email: null },
    );
    expect(login.user.id).toBe(admin.id);
    expect(await revokedAt(session)).toBeNull();
  });
});
