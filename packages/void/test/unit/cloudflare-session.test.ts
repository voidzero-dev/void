import { utimesSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readUserPreferences, writeAuthConfigFile } from '@cloudflare/workers-auth/cf';
import type { CloudflareOperation } from '@void/deploy-cloudflare';
import { log } from '@voidzero-dev/vite-plus-prompts';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vite-plus/test';
import { pathExists } from '../../../../test/path-exists.ts';
import { runCloudflareCommand } from '../../src/cli/cloudflare-cmd.ts';
import { executeCloudflareOperation } from '../../src/cli/cloudflare-executor.ts';
import {
  cloudflareApiForProject,
  readCloudflareCredentials,
  readCloudflareWhoami,
  runCloudflareAuthOperation,
} from '../../src/cli/cloudflare-session.ts';
// oxlint-disable-next-line import/no-namespace -- The test replaces or spies on members of the module object.
import * as terminalOutput from '../../src/cli/output.ts';
import {
  bindCfProfile,
  cfProfileAuth,
  saveCfSession,
  startCloudflareStandIn,
  isolateCloudflareSessionHome,
} from '../helpers/cloudflare-session.ts';

const paths = isolateCloudflareSessionHome();
const DEFAULT = {
  email: 'default@example.test',
  accounts: [{ id: 'default-account', name: 'Default account' }],
};
const PERSONAL = {
  email: 'personal@example.test',
  accounts: [{ id: 'personal-account', name: 'Personal account' }],
};
const TOKEN = {
  tokenStatus: 'active' as const,
  accounts: [{ id: 'token-account', name: 'Token account' }],
};
const KEY = {
  email: 'key-owner@example.test',
  accounts: [{ id: 'key-account', name: 'Key account' }],
};
const identities = {
  'synthetic-default': DEFAULT,
  'synthetic-personal': PERSONAL,
  'synthetic-rotated': PERSONAL,
  'synthetic-api-token': TOKEN,
  'synthetic-global-key': KEY,
};
let output: Array<string>;

beforeEach(() => {
  output = [];
  vi.spyOn(terminalOutput, 'printSuccess').mockImplementation((message) => {
    output.push(message);
  });
  for (const level of ['info', 'success', 'warn'] as const) {
    vi.spyOn(log, level).mockImplementation((message) => {
      output.push(String(message));
    });
  }
});
afterEach(() => {
  vi.restoreAllMocks();
});

const bindings = async () =>
  await readFile(join(paths.home, 'cloudflare', 'profiles', 'directory-bindings.json'), 'utf8');

describe('the cf profile Void uses for a project', () => {
  it.each([
    ['the profile bound to the project', 'personal', PERSONAL],
    ['the default profile', undefined, DEFAULT],
  ] as const)('reads %s, the one cf uses there', async (_, bound, identity) => {
    // A project bound to another cf profile signs in as that profile's user, never the default.
    const standIn = await startCloudflareStandIn(identities);
    saveCfSession('default', { token: 'synthetic-default' });
    saveCfSession('personal', { token: 'synthetic-personal', scopes: ['workers:write'] });
    if (bound) {
      bindCfProfile(bound, paths.project);
    }
    await expect(readCloudflareWhoami(paths.project)).resolves.toEqual({
      loggedIn: true,
      accounts: identity.accounts,
      email: identity.email,
      tokenPermissions: bound ? ['workers:write'] : ['account:read', 'user:read', 'workers:write'],
      profile: bound ?? 'default',
      authType: 'OAuth Token',
    });
    expect(new Set(standIn.apiRequests().map((request) => request.headers['user-agent']))).toEqual(
      new Set(['cf-cli/1.1.0']),
    );
  });

  it('lets CLOUDFLARE_AUTH_PROFILE override the directory binding', async () => {
    await startCloudflareStandIn(identities);
    saveCfSession('default', { token: 'synthetic-default' });
    saveCfSession('personal', { token: 'synthetic-personal' });
    bindCfProfile('personal', paths.project);
    vi.stubEnv('CLOUDFLARE_AUTH_PROFILE', 'default');
    await expect(readCloudflareCredentials(paths.project)).resolves.toMatchObject({
      kind: 'oauth',
      profile: 'default',
      token: 'synthetic-default',
    });
  });

  it('moves a plaintext cf sign-in into the encrypted store and keeps cf there', async () => {
    vi.stubEnv('CLOUDFLARE_AUTH_USE_KEYRING', 'false');
    writeAuthConfigFile({
      oauth_token: 'synthetic-legacy',
      refresh_token: 'synthetic-refresh',
      expiration_time: new Date(Date.now() + 3_600_000).toISOString(),
      scopes: [],
    });
    vi.stubEnv('CLOUDFLARE_AUTH_USE_KEYRING', undefined);
    await expect(readCloudflareCredentials(paths.project)).resolves.toMatchObject({
      token: 'synthetic-legacy',
    });
    const store = cfProfileAuth().getCredentialStore().path();
    expect(store).toMatch(/\.enc$/);
    expect(await readFile(store, 'utf8')).not.toContain('synthetic-legacy');
    expect(await pathExists(store.replace(/\.enc$/, '.json'))).toBe(false);
    // cf reads this preference, so its later logins stay in the encrypted store too.
    expect(readUserPreferences().keyring_enabled).toBe(true);
  });

  it('respects an explicit plaintext storage setting', async () => {
    vi.stubEnv('CLOUDFLARE_AUTH_USE_KEYRING', 'false');
    saveCfSession('default', { token: 'synthetic-plaintext' });
    expect(cfProfileAuth().getCredentialStore().path()).not.toMatch(/\.enc$/);
    await expect(readCloudflareCredentials(paths.project)).resolves.toMatchObject({
      token: 'synthetic-plaintext',
    });
    expect(readUserPreferences().keyring_enabled).not.toBe(true);
  });

  it('refreshes an expired sign-in once, saves it, and sends the new bearer', async () => {
    const standIn = await startCloudflareStandIn(
      { 'synthetic-refreshed': DEFAULT },
      { refreshedToken: 'synthetic-refreshed' },
    );
    saveCfSession('default', {
      token: 'synthetic-expired',
      refreshToken: 'synthetic-expired-refresh',
      expiresAt: new Date(Date.now() - 60_000),
    });
    const api = await cloudflareApiForProject(paths.project);
    await expect(api.request('GET', '/user')).resolves.toEqual({ email: DEFAULT.email });
    await api.request('GET', '/user');
    const refreshes = standIn.requests.filter((request) => request.path === '/oauth2/token');
    expect(refreshes).toHaveLength(1);
    expect(new URLSearchParams(refreshes[0]?.body).get('refresh_token')).toBe(
      'synthetic-expired-refresh',
    );
    expect(standIn.apiRequests().map((request) => request.headers.authorization)).toEqual([
      'Bearer synthetic-refreshed',
      'Bearer synthetic-refreshed',
    ]);
    expect(cfProfileAuth().readAuthCredentials()).toMatchObject({
      oauth_token: 'synthetic-refreshed',
      refresh_token: 'synthetic-refreshed-refresh',
    });
  });

  it('reads as signed out when an expired sign-in cannot be refreshed', async () => {
    await startCloudflareStandIn(identities);
    saveCfSession('default', {
      token: 'synthetic-expired',
      expiresAt: new Date(Date.now() - 60_000),
    });
    await expect(readCloudflareWhoami(paths.project)).resolves.toEqual({ loggedIn: false });
    await expect(cloudflareApiForProject(paths.project)).rejects.toThrow(
      'Cloudflare authentication is required.',
    );
  });
});

describe('an OAuth sign-in across a deploy', () => {
  const run = (operation: CloudflareOperation) =>
    executeCloudflareOperation(operation, {
      root: paths.project,
      accountId: 'default-account',
      capture: true,
    });

  beforeEach(() => {
    // A sign-in already in the encrypted store, as Void keeps it.
    vi.stubEnv('CLOUDFLARE_AUTH_USE_KEYRING', 'true');
  });

  it('reads the encrypted store once for every Cloudflare operation', async () => {
    const standIn = await startCloudflareStandIn(identities);
    saveCfSession('default', { token: 'synthetic-default' });
    paths.keychainReads = 0;
    const results = await Promise.all([
      run({ type: 'workers.list' }),
      run({ type: 'workers.list' }),
      run({ type: 'auth.whoami' }),
    ]);
    results.push(await run({ type: 'auth.token' }), await run({ type: 'workers.list' }));
    await (await cloudflareApiForProject(paths.project)).request('GET', '/user');
    expect(results.map((result) => [result.status, result.stderr])).toEqual(
      Array.from({ length: 5 }, () => [0, '']),
    );
    expect(standIn.apiRequests().length).toBeGreaterThan(5);
    expect(paths.keychainReads).toBe(1);
  });

  it('refreshes a bearer that expires during the deploy once', async () => {
    const standIn = await startCloudflareStandIn(
      { 'synthetic-default': DEFAULT, 'synthetic-refreshed': DEFAULT },
      { refreshedToken: 'synthetic-refreshed' },
    );
    saveCfSession('default', {
      token: 'synthetic-default',
      expiresAt: new Date(Date.now() + 60_000),
    });
    vi.useFakeTimers({ toFake: ['Date'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    await expect(run({ type: 'workers.list' })).resolves.toMatchObject({ status: 0 });
    vi.setSystemTime(Date.now() + 120_000);
    await Promise.all([run({ type: 'workers.list' }), run({ type: 'workers.list' })]);
    const reads = paths.keychainReads;
    await run({ type: 'workers.list' });
    expect(paths.keychainReads).toBe(reads);
    expect(standIn.requests.filter((request) => request.path === '/oauth2/token')).toHaveLength(1);
    expect(standIn.apiRequests().map((request) => request.headers.authorization)).toEqual([
      'Bearer synthetic-default',
      'Bearer synthetic-refreshed',
      'Bearer synthetic-refreshed',
      'Bearer synthetic-refreshed',
    ]);
  });

  it('uses a sign-in another process saved during the deploy', async () => {
    const standIn = await startCloudflareStandIn(identities);
    // Two saves of the same size within the file system's timestamp resolution, as two quick
    // writes on Linux can be: the file keeps its size and modification time.
    const store = cfProfileAuth().getCredentialStore().path();
    const savedAt = new Date(Math.floor(Date.now() / 1000) * 1000);
    saveCfSession('default', { token: 'synthetic-default' });
    utimesSync(store, savedAt, savedAt);
    await run({ type: 'workers.list' });
    saveCfSession('default', { token: 'synthetic-rotated' });
    utimesSync(store, savedAt, savedAt);
    await run({ type: 'workers.list' });
    expect(standIn.apiRequests().map((request) => request.headers.authorization)).toEqual([
      'Bearer synthetic-default',
      'Bearer synthetic-rotated',
    ]);
  });
});

describe('credentials in the environment', () => {
  it.each(['CLOUDFLARE_API_TOKEN', 'CF_API_TOKEN'] as const)(
    '%s takes precedence over the cf profile',
    async (name) => {
      const standIn = await startCloudflareStandIn(identities);
      saveCfSession('default', { token: 'synthetic-default' });
      vi.stubEnv(name, 'synthetic-api-token');
      await expect(readCloudflareWhoami(paths.project)).resolves.toEqual({
        loggedIn: true,
        accounts: TOKEN.accounts,
        profile: 'default',
        authType: 'API Token',
      });
      expect(
        new Set(standIn.apiRequests().map((request) => request.headers.authorization)),
      ).toEqual(new Set(['Bearer synthetic-api-token']));
      expect(standIn.apiRequests().map((request) => request.path)).toContain(
        '/client/v4/user/tokens/verify',
      );
      await expect(
        runCloudflareAuthOperation(paths.project, { type: 'auth.token' }),
      ).resolves.toMatchObject({
        status: 0,
        data: { type: 'api_token', token: 'synthetic-api-token' },
      });
    },
  );

  it('treats a disabled API token as signed out', async () => {
    await startCloudflareStandIn({
      'synthetic-api-token': { ...TOKEN, email: 'someone@example.test', tokenStatus: 'disabled' },
    });
    vi.stubEnv('CLOUDFLARE_API_TOKEN', 'synthetic-api-token');
    await expect(readCloudflareWhoami(paths.project)).resolves.toEqual({ loggedIn: false });
  });

  it('a Global API Key with its email takes precedence over an API token', async () => {
    const standIn = await startCloudflareStandIn(identities);
    vi.stubEnv('CF_API_KEY', 'synthetic-global-key');
    vi.stubEnv('CLOUDFLARE_EMAIL', KEY.email);
    vi.stubEnv('CLOUDFLARE_API_TOKEN', 'synthetic-api-token');
    await expect(readCloudflareCredentials(paths.project)).resolves.toMatchObject({
      kind: 'api-key',
      environmentVariable: 'CF_API_KEY',
    });
    await expect(readCloudflareWhoami(paths.project)).resolves.toMatchObject({
      loggedIn: true,
      email: KEY.email,
      accounts: KEY.accounts,
      authType: 'Global API Key',
    });
    expect(standIn.apiRequests().every((request) => !request.headers.authorization)).toBe(true);
    expect(standIn.apiRequests()[0]?.headers).toMatchObject({
      'x-auth-key': 'synthetic-global-key',
      'x-auth-email': KEY.email,
    });
    // A key has no bearer; the result says so, so the caller can name the next step.
    await expect(
      runCloudflareAuthOperation(paths.project, { type: 'auth.token' }),
    ).resolves.toMatchObject({ status: 1, data: { type: 'api_key' } });
  });

  it('ignores a Global API Key without its email', async () => {
    vi.stubEnv('CLOUDFLARE_API_KEY', 'synthetic-global-key');
    vi.stubEnv('CLOUDFLARE_API_TOKEN', 'synthetic-api-token');
    await expect(readCloudflareCredentials(paths.project)).resolves.toMatchObject({
      kind: 'api-token',
    });
  });
});

describe('void cloudflare commands', () => {
  let stdinTty: PropertyDescriptor | undefined;
  beforeEach(() => {
    stdinTty = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
    Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: false });
  });
  afterEach(() => {
    if (stdinTty) {
      Object.defineProperty(process.stdin, 'isTTY', stdinTty);
    } else {
      Reflect.deleteProperty(process.stdin, 'isTTY');
    }
  });

  it('status shows the user, credential source, cf profile and deployment account', async () => {
    await startCloudflareStandIn(identities);
    saveCfSession('personal', { token: 'synthetic-personal' });
    bindCfProfile('personal', paths.project);
    await writeFile(
      join(paths.project, 'wrangler.jsonc'),
      '{ "name": "app", "account_id": "personal-account" }',
    );
    await runCloudflareCommand(paths.project, { subcommand: 'status' });
    expect(output).toEqual([
      [
        'Signed in to Cloudflare.',
        `User: ${PERSONAL.email}`,
        'Authentication: OAuth Token',
        'cf profile: personal',
        'Accessible accounts:',
        '  Personal account (personal-account)',
        'Deployment account: Personal account (personal-account) (from wrangler.jsonc).',
      ].join('\n'),
    ]);
  });

  it('status names the token in the environment without printing it', async () => {
    await startCloudflareStandIn(identities);
    vi.stubEnv('CLOUDFLARE_API_TOKEN', 'synthetic-api-token');
    await runCloudflareCommand(paths.project, { subcommand: 'status' });
    expect(output.join('\n')).toContain('Authentication: API Token');
    expect(output.join('\n')).toContain('Environment credentials: CLOUDFLARE_API_TOKEN');
    expect(output.join('\n')).not.toContain('synthetic-api-token');
  });

  it('status says to sign in without a session', async () => {
    await startCloudflareStandIn(identities);
    await expect(runCloudflareCommand(paths.project, { subcommand: 'status' })).rejects.toThrow(
      'Not signed in to Cloudflare. Run `void cloudflare login`.',
    );
  });

  it.each([
    ['the profile bound to the project', 'personal'],
    ['the default profile', undefined],
  ] as const)('logout signs out of %s and keeps the other profiles', async (_, bound) => {
    // `cf auth logout` clears only the default profile, so a project bound to another one kept
    // deploying as that user after `void cloudflare logout` said it had signed out.
    const standIn = await startCloudflareStandIn(identities);
    saveCfSession('default', { token: 'synthetic-default' });
    saveCfSession('personal', { token: 'synthetic-personal' });
    bindCfProfile(bound ?? 'personal', bound ? paths.project : join(paths.home, 'elsewhere'));
    const before = await bindings();

    await runCloudflareCommand(paths.project, { subcommand: 'logout' });

    const signedOut = bound ?? 'default';
    const kept = signedOut === 'default' ? 'personal' : 'default';
    expect(output).toEqual(['Signed out of Cloudflare.']);
    expect(await pathExists(cfProfileAuth(signedOut).getCredentialStore().path())).toBe(false);
    expect(cfProfileAuth(kept).readAuthCredentials()?.oauth_token).toBe(`synthetic-${kept}`);
    expect(
      standIn.requests
        .filter((request) => request.path === '/oauth2/revoke')
        .map((request) => new URLSearchParams(request.body).get('token')),
    ).toEqual([`synthetic-${signedOut}-refresh`]);
    // The binding stays, so the next login signs the same profile in again.
    expect(await bindings()).toBe(before);
  });

  it('login refuses to run outside an interactive terminal', async () => {
    await startCloudflareStandIn(identities);
    await expect(runCloudflareCommand(paths.project, { subcommand: 'login' })).rejects.toThrow(
      'interactive terminal',
    );
  });

  it.each(['CLOUDFLARE_API_TOKEN', 'CF_API_TOKEN'])(
    'login refuses while %s is set, without printing it',
    async (name) => {
      vi.stubEnv(name, 'synthetic-secret-never-print');
      const error = await runCloudflareCommand(paths.project, { subcommand: 'login' }).catch(
        (error: unknown) => error as Error,
      );
      expect(String(error)).toContain(name);
      expect(String(error)).not.toContain('synthetic-secret-never-print');
    },
  );

  it('login refuses while a Global API Key pair is set, without printing either value', async () => {
    vi.stubEnv('CF_API_KEY', 'synthetic-global-key');
    vi.stubEnv('CLOUDFLARE_EMAIL', 'credential-email@example.test');
    const error = await runCloudflareCommand(paths.project, { subcommand: 'login' }).catch(
      (error: unknown) => error as Error,
    );
    expect(String(error)).toContain('CF_API_KEY');
    expect(String(error)).toContain('CLOUDFLARE_EMAIL');
    expect(String(error)).not.toContain('synthetic-global-key');
    expect(String(error)).not.toContain('credential-email@example.test');
  });
});
