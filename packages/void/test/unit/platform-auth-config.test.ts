import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { multiselect, select } from '../../src/cli/interactive-prompts.ts';
import { OperatorClient } from '../../src/cli/operator-client.ts';
import { parsePlatformArgs } from '../../src/cli/platform-argv.ts';
import {
  runPlatformAuthConfig,
  waitForPlatformLoginTest,
} from '../../src/cli/platform-auth-config.ts';
import { parsePlatformConfigArgs } from '../helpers/cli-args.ts';

vi.mock('../../src/cli/operator-auth.ts', () => ({
  resolveOperatorOrigin: () => 'https://api.example.com',
  readOperatorToken: () => 'operator-fixture',
}));
vi.mock('../../src/cli/auth.ts', () => ({ openBrowser: vi.fn() }));
vi.mock('../../src/cli/interactive-prompts.ts', async (original) => ({
  ...(await original<typeof import('../../src/cli/interactive-prompts.ts')>()),
  multiselect: vi.fn(),
  select: vi.fn(),
}));
let directory: string;
let calls: Array<{ url: string; body?: Record<string, unknown> }>;
const configuration = {
  id: 'company',
  kind: 'oidc',
  label: 'Company SSO',
  clientId: 'client',
  issuer: 'https://identity.example.com',
};
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'void-auth-config-'));
  calls = [];
  vi.stubEnv('AUTH_CONFIG_TEST_SECRET', 'fixture-secret-do-not-print');
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = input.toString();
      const body = init?.body
        ? (JSON.parse(init.body as string) as Record<string, unknown>)
        : undefined;
      calls.push({ url, body });
      if (init?.method === 'GET') {
        return Response.json({
          initialized: true,
          revision: 1,
          methods: [
            { id: 'company', label: 'Company SSO', enabled: true, revision: 1, configuration },
          ],
        });
      }
      return Response.json(
        body?.dryRun
          ? { dryRun: true, action: 'Configure login method', configuration }
          : { id: 'company', revision: 2, enabled: true, activeRevision: 1 },
      );
    }),
  );
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
});

describe('platform config auth arguments', () => {
  it('separates configuration from administrator session login', () => {
    expect(parsePlatformArgs(['config', 'auth'])).toMatchObject({
      subcommand: 'config',
      action: '',
    });
    expect(
      parsePlatformArgs([
        'config',
        'auth',
        'add',
        'oidc',
        '--id',
        'company',
        '--file',
        'login.json',
        '--client-secret-env',
        'OIDC_SECRET',
        '--yes',
      ]),
    ).toMatchObject({
      subcommand: 'config',
      action: 'add',
      target: 'oidc',
      id: 'company',
      file: 'login.json',
      clientSecretEnv: 'OIDC_SECRET',
      yes: true,
    });
  });
  it.each(
    [
      ['auth', 'disable'],
      ['auth', 'list', 'extra'],
      ['auth', 'add', 'microsoft'],
      ['auth', 'disable', '../company'],
      ['auth', 'disable', 'company', '--plan', '--yes'],
      ['auth', 'add', 'oidc', '--client-secret', 'literal-secret'],
      ['auth', 'show', 'company', '--file', 'config.json'],
      ['auth', 'disable', 'company', '--id', 'other'],
      ['auth', 'add', 'oidc', '--client-secret-env', 'bad=name'],
      ['auth', 'list', '--json', '--json'],
      ['auth', 'session'],
      ['auth', 'session', '--lifetime', '2w'],
      ['auth', 'session', '--lifetime', '0d'],
      ['auth', 'session', 'company', '--lifetime', '7d'],
      ['auth', 'admission', '--lifetime', '7d'],
    ].map((args) => ({ args })),
  )('rejects invalid or unsafe arguments %j', ({ args }) => {
    expect(() => parsePlatformConfigArgs(args)).toThrow();
  });
  it.each([
    [['auth', 'disable', 'company', '--yes', '--yes'], 'yes'],
    [['auth', 'list', '--connection', 'a', '--connection', 'b'], 'connection'],
    [['auth', 'session', '--lifetime', '7d', '--lifetime', '14d'], 'lifetime'],
  ])('refuses a repeated option %j', (args, flag) => {
    expect(() => parsePlatformConfigArgs(args)).toThrow(
      `platform: --${flag} can only be specified once.`,
    );
  });
});

describe('platform config auth execution', () => {
  it('sets the session lifetime from a duration', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await runPlatformAuthConfig(
      parsePlatformConfigArgs(['auth', 'session', '--lifetime', '7d', '--yes', '--json']),
    );
    const changes = calls.filter((call) => call.body);
    expect(changes.map((call) => call.url)).toEqual([
      'https://api.example.com/operator/v1/config/auth/session',
      'https://api.example.com/operator/v1/config/auth/session',
    ]);
    expect(changes[0]?.body).toEqual({ revision: 1, sessionSeconds: 604_800, dryRun: true });
    expect(changes[1]?.body).toEqual({ revision: 1, sessionSeconds: 604_800 });
    expect(parsePlatformConfigArgs(['auth', 'session', '--lifetime', '30m']).lifetime).toBe(1800);
    expect(parsePlatformConfigArgs(['auth', 'session', '--lifetime', '12h']).lifetime).toBe(43_200);
  });
  it('submits a normalized signup policy without requiring a login-method positional argument', async () => {
    const file = join(directory, 'signup.json');
    await writeFile(
      file,
      JSON.stringify({
        mode: 'company',
        connections: ['company'],
        access: false,
        clientSecret: 'unrelated-secret',
      }),
    );
    const output = vi.spyOn(console, 'log').mockImplementation(() => {});
    await runPlatformAuthConfig(
      parsePlatformConfigArgs(['auth', 'admission', '--file', file, '--yes', '--json']),
    );
    const changes = calls.filter((call) => call.body);
    expect(changes[1]?.url).toBe('https://api.example.com/operator/v1/config/auth/admission');
    expect(changes[1]?.body).toEqual({
      revision: 1,
      admission: { mode: 'company', connections: ['company'], access: false },
    });
    expect(JSON.stringify(output.mock.calls)).not.toContain('unrelated-secret');
  });
  it('prints exactly one JSON preview without applying a change or displaying its secret', async () => {
    const file = join(directory, 'config.json');
    await writeFile(file, JSON.stringify(configuration));
    const output = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await runPlatformAuthConfig(
      parsePlatformConfigArgs([
        'auth',
        'configure',
        'company',
        '--file',
        file,
        '--client-secret-env',
        'AUTH_CONFIG_TEST_SECRET',
        '--plan',
        '--json',
      ]),
    );
    expect(output).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(output.mock.calls)).not.toContain('fixture-secret-do-not-print');
    const changes = calls.filter((call) => call.body);
    expect(changes).toHaveLength(1);
    expect(changes[0]?.body).toMatchObject({
      dryRun: true,
      clientSecret: 'fixture-secret-do-not-print',
      revision: 1,
    });
    expect(changes[0]?.url).toBe(
      'https://api.example.com/operator/v1/config/auth/connections/company/configure',
    );
  });
  it('preserves saved secrets when editing nonsecret configuration and previews before applying', async () => {
    const file = join(directory, 'config.json');
    await writeFile(file, JSON.stringify({ label: 'New name' }));
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await runPlatformAuthConfig(
      parsePlatformConfigArgs(['auth', 'configure', 'company', '--file', file, '--yes', '--json']),
    );
    const changes = calls.filter((call) => call.body);
    expect(changes).toHaveLength(2);
    expect(changes[0]?.body).toMatchObject({ dryRun: true, configuration: { label: 'New name' } });
    expect(changes[1]?.body).not.toHaveProperty('dryRun');
    expect(changes[1]?.body).not.toHaveProperty('clientSecret');
  });
  it('rejects secret-bearing files and conflicting connection IDs before any mutation', async () => {
    const file = join(directory, 'config.json');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await writeFile(file, JSON.stringify({ ...configuration, clientSecret: 'plaintext' }));
    await expect(
      runPlatformAuthConfig(
        parsePlatformConfigArgs(['auth', 'configure', 'company', '--file', file, '--yes']),
      ),
    ).rejects.toThrow('--client-secret-env');
    await writeFile(file, JSON.stringify({ ...configuration, id: 'other' }));
    await expect(
      runPlatformAuthConfig(
        parsePlatformConfigArgs(['auth', 'configure', 'company', '--file', file, '--yes']),
      ),
    ).rejects.toThrow('match');
    expect(calls.every((call) => !call.body)).toBe(true);
  });
  it('lists login methods as readable text, and as JSON only with --json', async () => {
    const output = vi.spyOn(console, 'log').mockImplementation(() => {});
    await runPlatformAuthConfig(parsePlatformConfigArgs(['auth', 'list']));
    const human = output.mock.calls.map(([line]) => String(line)).join('\n');
    expect(human.trimStart().startsWith('{')).toBe(false);
    expect(human).toContain('Initialized: true');
    expect(human).toContain('Company SSO');

    output.mockClear();
    await runPlatformAuthConfig(parsePlatformConfigArgs(['auth', 'list', '--json']));
    expect(JSON.parse(String(output.mock.calls[0]?.[0]))).toMatchObject({
      initialized: true,
      methods: [{ id: 'company' }],
    });
  });
  it('does not open or poll a browser test sent by another origin', async () => {
    const client = new OperatorClient('https://api.example.com', 'fixture');
    await expect(
      waitForPlatformLoginTest(client, {
        id: 'test',
        url: 'https://attacker.example.com/auth/test',
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      }),
    ).rejects.toThrow('different platform');
    expect(calls).toHaveLength(0);
  });
});

describe('interactive company signup choice', () => {
  const oidc = { ...configuration, allowedDomains: [], requiredGroups: [] };
  const google = {
    id: 'google',
    kind: 'google',
    label: 'Google',
    clientId: 'google-client',
    issuer: 'https://accounts.google.com',
    allowedDomains: ['example.com'],
    requiredGroups: [],
  };
  let tty: boolean;
  beforeEach(() => {
    tty = process.stdin.isTTY;
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.mocked(select).mockResolvedValue('company');
    vi.mocked(multiselect).mockImplementation(async (choice) =>
      (choice as { options: Array<{ value: string }> }).options.map((option) => option.value),
    );
  });
  afterEach(() => {
    Object.defineProperty(process.stdin, 'isTTY', { value: tty, configurable: true });
  });

  function listMethods(configurations: Array<Record<string, unknown>>) {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        calls.push({
          url: input.toString(),
          body: init?.body
            ? (JSON.parse(init.body as string) as Record<string, unknown>)
            : undefined,
        });
        return init?.method === 'GET'
          ? Response.json({
              initialized: true,
              revision: 1,
              admission: { mode: 'restricted' },
              protection: false,
              methods: configurations.map(({ active, ...entry }) => ({
                id: entry.id,
                label: entry.label,
                enabled: true,
                revision: 1,
                configuration: entry,
                activeConfiguration: active ?? entry,
              })),
            })
          : Response.json({ applied: true });
      }),
    );
  }

  it('offers only logins that restrict membership', async () => {
    listMethods([oidc, google]);
    await runPlatformAuthConfig(parsePlatformConfigArgs(['auth', 'admission', '--yes']));
    expect(
      vi
        .mocked(multiselect)
        .mock.calls.map(([choice]) =>
          (choice as { options: Array<{ value: string }> }).options.map((option) => option.value),
        ),
    ).toEqual([['google']]);
    expect(calls.at(-1)?.body).toEqual({
      revision: 1,
      admission: { mode: 'company', connections: ['google'], access: false },
    });
  });

  it('judges the enabled revision, not a pending edit', async () => {
    listMethods([{ ...oidc, requiredGroups: ['employees'], active: oidc }, google]);
    await runPlatformAuthConfig(parsePlatformConfigArgs(['auth', 'admission', '--yes']));
    expect(
      vi
        .mocked(multiselect)
        .mock.calls.map(([choice]) =>
          (choice as { options: Array<{ value: string }> }).options.map((option) => option.value),
        ),
    ).toEqual([['google']]);
  });

  it('refuses company signup when the only login is OIDC without a required group', async () => {
    listMethods([oidc]);
    await expect(
      runPlatformAuthConfig(parsePlatformConfigArgs(['auth', 'admission', '--yes'])),
    ).rejects.toThrow(
      new Error('platform: Configure a company-restricted login or Access protection first.'),
    );
    expect(multiselect).not.toHaveBeenCalled();
    expect(calls.filter((call) => call.body)).toEqual([]);
  });
});
