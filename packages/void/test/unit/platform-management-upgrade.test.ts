import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Writable } from 'node:stream';
import { stripVTControlCharacters } from 'node:util';
import { encodeCloudflareVersionMessage } from '@void/deploy-cloudflare';
import {
  createPlatformDeploymentManifest,
  parsePlatformAuthenticationSetup,
  createPlatformInstallationManifest,
  createPlatformResourceOwnershipMarker,
  PLATFORM_DISABLED_KEY,
  recordInstallationResource,
  recordInstallationStep,
  transitionInstallation,
} from '@void/platform';
import type { PlatformInstallationManifest } from '@void/platform';
import { getPlatformRuntimeDirectory, resolvePlatformRuntime } from '@void/platform/installer';
import { assert, afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { Buffer } from '../../src/cli/node-buffer.ts';
import { printSuccess } from '../../src/cli/output.ts';

type CreateSecrets =
  typeof import('../../src/cli/platform-installer-secrets.ts').createPlatformInstallationSecrets;
type PatchSettings =
  import('../../src/cli/platform-cloudflare.ts').PlatformCloudflareClient['patchDispatchNamespaceScriptSettings'];

const state = vi.hoisted(() => ({
  cfRunner: vi.fn(),
  cloudflared: vi.fn(),
  /** Saved Cloudflare Access sign-ins, by keychain account. */
  accessSignIns: new Map<string, string>(),
  platformDomain: 'example.com',
  createSecrets:
    vi.fn<(input: Parameters<CreateSecrets>[0]) => Partial<ReturnType<CreateSecrets>>>(),
  getWorkerLastDeployedFrom: vi.fn(),
  clientTokens: [] as Array<string>,
  clientCredentials: [] as Array<unknown>,
  /** Answers browser-login AI Gateway requests through the real client. */
  aiGatewayStatus: 0,
  operatorCredential: undefined as
    | { source: 'environment' | 'saved' | 'oauth'; token: string }
    | undefined,
  listAccounts: vi.fn(),
  listWorkerNames: vi.fn(),
  listNamespaceScripts: vi.fn(),
  patchScriptSettings: vi.fn<PatchSettings>(),
  request: vi.fn<(path: string, init?: RequestInit) => Promise<unknown>>(),
  requiredGatewayToken: '',
  events: [] as Array<string>,
  manifest: undefined as PlatformInstallationManifest | undefined,
  /** The copy on this computer, when it differs from `manifest` in the database. */
  localManifest: undefined as PlatformInstallationManifest | undefined,
  readDatabaseManifest:
    vi.fn<
      typeof import('../../src/cli/platform-installer.ts').readPlatformDatabaseLifecycleManifest
    >(),
  prepareDatabase: vi.fn(),
  assertRollbackSafe: vi.fn(),
  assertPlanRollbackSafe: vi.fn(),
  preflightDatabaseUpgrade: vi.fn(),
  publishAiLogging: vi.fn(),
  readAdministratorSetup: vi.fn(),
  readAuthenticationState: vi.fn(),
  readPlanZeroTrust: vi.fn(),
  readProjectZeroTrust: vi.fn(),
  releaseDatabase: vi.fn(),
  spinner: vi.fn(),
  progress: {
    start: vi.fn(),
    message: vi.fn(),
    stop: vi.fn(),
    error: vi.fn(),
    clear: vi.fn(),
    pause: vi.fn(),
    resume: vi.fn(),
  },
  runtime: undefined as ReturnType<typeof resolvePlatformRuntime> | undefined,
  wait: vi.fn(),
}));

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawnSync: state.cloudflared,
}));
vi.mock('../../src/cli/keyring.ts', () => ({
  readKeyringPassword: (_service: string, account: string) =>
    state.accessSignIns.get(account) ?? null,
  writeKeyringPassword: () => true,
}));

// Do not wait before a read is done again.
vi.mock('node:timers/promises', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:timers/promises')>()),
  setTimeout: state.wait,
}));

vi.mock('../../src/cli/output.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/cli/output.ts')>()),
  createSpinner: state.spinner,
  printSuccess: vi.fn(),
}));

vi.mock('../../src/cli/interactive-prompts.ts', () => import('@voidzero-dev/vite-plus-prompts'));
vi.mock('@voidzero-dev/vite-plus-prompts', () => ({
  confirm: vi.fn(),
  isCancel: () => false,
  log: { info: vi.fn(), step: vi.fn(), success: vi.fn(), warn: vi.fn() },
  note: vi.fn(),
  outro: vi.fn(),
  select: vi.fn(),
}));

vi.mock('../../src/cli/platform-auth.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/cli/platform-auth.ts')>();
  return {
    ...actual,
    assertPlatformOperatorCredentialCanApplyPlan: vi.fn(),
    resolvePlatformCloudflareCredential: vi.fn(
      async (...args: Parameters<typeof actual.resolvePlatformCloudflareCredential>) =>
        state.operatorCredential ?? actual.resolvePlatformCloudflareCredential(...args),
    ),
  };
});

vi.mock('../../src/cli/platform-cloudflare.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/cli/platform-cloudflare.ts')>();
  return {
    ...actual,
    PlatformCloudflareClient: class {
      constructor(
        private readonly token: string,
        private readonly options?: { credential?: unknown },
      ) {
        state.clientTokens.push(token);
        state.clientCredentials.push(options?.credential);
      }

      withAiGatewayToken(
        token: string,
        credential: ConstructorParameters<typeof actual.PlatformCloudflareClient>[1] extends
          | { credential?: infer Label }
          | undefined
          ? Label
          : never,
      ) {
        // The real client names the token when Cloudflare refuses it.
        const real = new actual.PlatformCloudflareClient(this.token, {
          credential: this.options?.credential as never,
          fetcher: async () =>
            Response.json(
              { success: false, errors: [{ message: 'Authentication error' }] },
              { status: state.aiGatewayStatus || 401 },
            ),
        }).withAiGatewayToken(token, credential);
        return Object.assign(Object.create(this) as this, {
          listAiGateways: (accountId: string) => real.listAiGateways(accountId),
        });
      }
      listAccounts = state.listAccounts;
      listWorkerNames = state.listWorkerNames;
      listDispatchNamespaceScripts = state.listNamespaceScripts;
      patchDispatchNamespaceScriptSettings = state.patchScriptSettings;
      request = state.request;
      getWorkerLastDeployedFrom = state.getWorkerLastDeployedFrom;
      async getKvValue() {
        return JSON.stringify(state.manifest);
      }

      async listAiGateways() {
        if (state.requiredGatewayToken && this.token !== state.requiredGatewayToken) {
          throw new actual.PlatformCloudflareApiError(
            'Authentication error',
            403,
            '/accounts/account/ai-gateway/gateways',
          );
        }
        return [];
      }

      async listDispatchNamespaces() {
        return [];
      }

      async listHyperdriveConfigs() {
        return [];
      }

      async listKvNamespaces() {
        const routing = state.manifest?.resources.find((resource) => resource.key === 'routing-kv');
        return routing ? [{ id: routing.id, name: routing.name }] : [];
      }

      async listR2Buckets() {
        return [];
      }

      async putKvValue(_account: string, _namespace: string, key: string) {
        state.events.push(`put:${key}`);
      }
    },
  };
});

vi.mock('../../src/cli/platform-installer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/cli/platform-installer.ts')>();
  return {
    ...actual,
    acquirePlatformDatabaseLifecycleLock: vi.fn(async () => {
      const release = Object.assign(
        async () => {
          await state.releaseDatabase();
          state.events.push('outer-release');
        },
        {
          authoritativeManifest: state.manifest,
          checkpoint: vi.fn(),
          prepareDatabase: state.prepareDatabase,
          assertRollbackSafe: state.assertRollbackSafe,
          preflightDatabaseUpgrade: state.preflightDatabaseUpgrade,
          publishAiLogging: state.publishAiLogging,
          readAdministratorSetup: state.readAdministratorSetup,
          readAuthenticationState: state.readAuthenticationState,
          readProjectZeroTrust: state.readProjectZeroTrust,
        },
      );
      return release;
    }),
    createPlatformInstallationSecrets: state.createSecrets,
    installPlatform: vi.fn(async (...args: Parameters<typeof actual.installPlatform>) => {
      expect(state.progress.start).toHaveBeenCalled();
      expect(state.progress.stop).not.toHaveBeenCalled();
      const existing = args[2];
      const dependencies = args[3];
      const borrowed = await dependencies.acquireDatabaseLifecycleLock(
        'postgres://database',
        existing!.id,
        existing!.ownershipNonce,
      );
      expect(borrowed.prepareDatabase).toBe(state.prepareDatabase);
      expect(borrowed.assertRollbackSafe).toBe(state.assertRollbackSafe);
      // Every upgrade and repair republishes AI logging settings on the held connection.
      expect(borrowed.publishAiLogging).toBe(state.publishAiLogging);
      expect(borrowed.readAuthenticationState).toBe(state.readAuthenticationState);
      await borrowed.readAuthenticationState!();
      dependencies.onFirstWrite?.();
      state.events.push('installer-start');
      dependencies.onProgress?.('Deploying the api service');
      await borrowed.prepareDatabase!(
        state.runtime!.directory,
        state.runtime!.manifest.database,
        existing!.platformVersion,
        false,
      );
      state.events.push('installer-finish');
      dependencies.onProgress?.('Verifying the enabled platform');
      await borrowed();
      return {
        manifest: existing!,
        waitingForDns: false,
        waitingForSandboxDrain: false,
        zoneNameServers: [],
      };
    }),
    loadPlatformRuntime: vi.fn(() => state.runtime),
    readPlatformDatabaseLifecycleManifest: state.readDatabaseManifest,
    assertPlatformRollbackSafe: state.assertPlanRollbackSafe,
    readPlatformProjectZeroTrustState: state.readPlanZeroTrust,
    resolveBootstrapGitHubId: vi.fn(),
  };
});

vi.mock('../../src/cli/platform-installer-process.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/cli/platform-installer-process.ts')>()),
  runPlatformWranglerAtApiBase: state.cfRunner,
}));

vi.mock('../../src/cli/platform-lifecycle.ts', () => ({
  assertNoninteractivePlatformMutationAcknowledged: vi.fn(),
  resolvePlatformInstallDatabaseUrl: () => 'postgres://database',
}));

vi.mock('../../src/cli/platform-plan.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/cli/platform-plan.ts')>();
  return {
    ...actual,
    createPlatformInstallPlan: vi.fn(async () => ({
      account: state.manifest!.account,
      actions: [
        {
          action: 'reuse',
          id: 'routing-kv-id',
          key: 'routing-kv',
          kind: 'kv-namespace',
          name: 'routing-kv',
          reason: 'already installed',
        },
      ],
      apiUrl: `https://api.${state.platformDomain}`,
      deployment: state.manifest!.deployment,
      installationId: state.manifest!.id,
      proxyUrl: `https://proxy.${state.platformDomain}`,
      workersSubdomain: 'workers.dev',
      zone: null,
    })),
    formatPlatformInstallPlan: vi.fn(() => 'upgrade plan'),
    revalidatePlatformInstallActions: vi.fn(),
  };
});

vi.mock('../../src/cli/platform-registry.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/cli/platform-registry.ts')>();
  return {
    ...actual,
    acquirePlatformLifecycleLock: vi.fn(() => () => state.events.push('local-release')),
    listInstallationManifests: vi.fn(() => [state.manifest]),
    readInstallationRecoverySecrets: vi.fn(() => ({ databaseUrl: 'postgres://database' })),
    readPendingInstallationSecrets: vi.fn(),
    resolveInstallationManifest: vi.fn(() => state.localManifest ?? state.manifest),
    writeInstallationManifest: vi.fn(),
    writePendingInstallationSecrets: vi.fn(),
  };
});

import { confirm, log, note } from '@voidzero-dev/vite-plus-prompts';
import { PlatformCloudflareApiError } from '../../src/cli/platform-cloudflare.ts';
import { authenticationSetupRequestHash } from '../../src/cli/platform-install-auth.ts';
import { activateInstallationAccessCredentials } from '../../src/cli/platform-install-preparation.ts';
import { recordWorkerCutoverStage } from '../../src/cli/platform-installer-cutover.ts';
import {
  platformHealthCheckUrls,
  verifyPlatformHealth,
} from '../../src/cli/platform-installer-health.ts';
import { mergePlatformLiveAuthenticationDeployment } from '../../src/cli/platform-installer-types.ts';
import {
  acquirePlatformDatabaseLifecycleLock,
  installPlatform,
  loadPlatformRuntime,
} from '../../src/cli/platform-installer.ts';
import { runInstalledPlatformCommand } from '../../src/cli/platform-management.ts';
import { createPlatformInstallPlan } from '../../src/cli/platform-plan.ts';
import type { PlatformInstallPlanAction } from '../../src/cli/platform-plan.ts';
import {
  acquirePlatformLifecycleLock,
  platformCredentialAccount,
  readInstallationRecoverySecrets,
  readPendingInstallationSecrets,
  writeInstallationManifest,
  writePendingInstallationSecrets,
} from '../../src/cli/platform-registry.ts';

const expectedRejection = (): never => {
  throw new Error('expected a rejection');
};

const installPlatformStub = vi.mocked(installPlatform).getMockImplementation()!;

const upgrade = (overrides: { plan?: boolean; yes?: boolean; customDomains?: true } = {}) =>
  runInstalledPlatformCommand({
    givenOptions: { yes: true },
    subcommand: 'upgrade',
    selector: state.manifest!.id,
    plan: false,
    runtime: '',
    yes: true,
    ...overrides,
  });

describe('installed platform upgrade', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('CLOUDFLARE_API_TOKEN', 'token');
    vi.stubEnv('CF_API_TOKEN', '');
    vi.stubGlobal('fetch', async () => Response.json({}));
    state.clientTokens.length = 0;
    state.clientCredentials.length = 0;
    state.aiGatewayStatus = 0;
    state.operatorCredential = undefined;
    state.requiredGatewayToken = '';
    state.localManifest = undefined;
    state.readDatabaseManifest.mockReset().mockImplementation(async () => state.manifest!);
    state.listAccounts.mockReset().mockResolvedValue([{ id: 'account', name: 'Account' }]);
    state.listWorkerNames.mockReset().mockResolvedValue([]);
    state.listNamespaceScripts
      .mockReset()
      .mockResolvedValue(['user-app-dpl', 'void-do-project-hash', 'other']);
    state.patchScriptSettings.mockReset().mockResolvedValue(undefined);
    state.request.mockReset().mockResolvedValue({ name: 'assets' });
    state.getWorkerLastDeployedFrom.mockReset().mockResolvedValue('cf_cli');
    state.wait.mockReset().mockResolvedValue(undefined);
    state.cfRunner.mockReset();
    vi.mocked(readInstallationRecoverySecrets).mockReturnValue({
      databaseUrl: 'postgres://database',
    });
    state.spinner.mockReturnValue(state.progress);
    state.releaseDatabase.mockReset().mockResolvedValue(undefined);
    state.createSecrets.mockReset().mockReturnValue({});
    state.events.length = 0;
    state.preflightDatabaseUpgrade.mockReset().mockResolvedValue(undefined);
    state.prepareDatabase.mockReset().mockImplementation(async (_directory, database) => {
      state.events.push(`prepare:${database.schemaDigest}`);
      return {
        appliedMigrations: 1,
        previousSchemaDigest: 'old-schema',
        schemaDigest: database.schemaDigest,
      };
    });
    state.readAuthenticationState.mockReset().mockResolvedValue(null);
    state.runtime = resolvePlatformRuntime(getPlatformRuntimeDirectory());
    const deployment = createPlatformDeploymentManifest({
      application: { baseDomain: 'apps.example.com', zoneName: 'example.com' },
      displayName: 'Example',
      installationSlug: 'example',
    });
    let manifest = createPlatformInstallationManifest({
      account: { id: 'account', name: 'Account' },
      createdAt: '2026-09-14T00:00:00.000Z',
      deployment,
      id: 'example-a1b2c3d4',
      ownershipNonce: '0123456789abcdef0123456789abcdef',
      platformVersion: '1.0.0',
    });
    manifest = recordInstallationResource(
      manifest,
      {
        configHash: 'hash',
        id: 'routing-kv-id',
        key: 'routing-kv',
        kind: 'kv-namespace',
        name: 'routing-kv',
        ownership: 'created',
        state: 'ready',
      },
      '2026-09-14T00:00:01.000Z',
    );
    manifest = recordInstallationStep(
      manifest,
      {
        completedAt: '2026-09-14T00:00:01.000Z',
        key: 'database-schema:old-schema',
        resultHash: 'old-schema',
      },
      '2026-09-14T00:00:01.000Z',
    );
    for (const status of [
      'planned',
      'provisioning',
      'deploying',
      'verifying',
      'installed',
    ] as const) {
      manifest = transitionInstallation(manifest, status, '2026-09-14T00:00:02.000Z');
    }
    state.manifest = manifest;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    delete process.env.VOID_PLATFORM_PROJECT_SECRET_ACTIVE_KEY_VERSION;
    delete process.env.VOID_PLATFORM_PROJECT_SECRET_KEYS_JSON;
  });

  it.each([
    { action: 'upgrade', sameRuntime: true, canResume: true },
    { action: 'upgrade', sameRuntime: false, canResume: false },
    { action: 'repair', sameRuntime: true, canResume: false },
  ] as const)(
    'reports saved $action state when upgrade is refused before writing (same runtime: $sameRuntime)',
    async ({ action, sameRuntime, canResume }) => {
      const installed = state.manifest!;
      state.manifest = {
        ...installed,
        status: 'verifying',
        operation: {
          id: 'interrupted-operation',
          fromVersion: installed.platformVersion,
          toVersion: state.runtime!.manifest.platformVersion,
          runtimeManifestSha256: sameRuntime ? state.runtime!.manifestSha256 : '0'.repeat(64),
          action,
          phase: 'verifying',
          startedAt: installed.updatedAt,
          updatedAt: installed.updatedAt,
        },
      };
      const refusal = new Error(
        'platform: The PostgreSQL database is not at the exact forward-only schema required for runtime rollback.',
      );
      vi.mocked(installPlatform).mockRejectedValueOnce(refusal);

      await expect(upgrade()).rejects.toBe(refusal);

      expect(note).toHaveBeenCalledWith(expect.any(String), 'Recovery');
      const lines = vi.mocked(log.info).mock.calls.map(([line]) => line);
      expect(lines).toContain('Check the state with: void platform status ' + installed.id);
      expect(lines.includes(`Continue with: void platform upgrade ${installed.id} --yes`)).toBe(
        canResume,
      );
    },
  );

  it.each(['a failure', 'waitingForDns', 'waitingForSandboxDrain'] as const)(
    'prints the command to continue on one line after %s',
    async (stop) => {
      const prompts = await vi.importActual<typeof import('@voidzero-dev/vite-plus-prompts')>(
        '@voidzero-dev/vite-plus-prompts',
      );
      let printed = '';
      const write = (chunk: string) => {
        printed += stripVTControlCharacters(chunk);
        return true;
      };
      vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => write(String(chunk)));
      const terminal = { columns: 80, write } as unknown as NodeJS.WritableStream & Writable;
      vi.mocked(note).mockImplementation((message, title) =>
        prompts.note(message, title, { output: terminal }),
      );
      vi.mocked(log.info).mockImplementation((message, options) =>
        prompts.log.info(message, { output: terminal, ...options }),
      );
      vi.mocked(installPlatform).mockImplementationOnce(async (_plan, _secrets, manifest) => {
        if (stop === 'a failure') {
          throw new Error('The upload failed.');
        }
        return {
          manifest: manifest!,
          waitingForDns: false,
          waitingForSandboxDrain: false,
          zoneNameServers: [],
          [stop]: true,
        };
      });
      const runtime = '/Users/administrator/projects/platform/packages/platform/dist/runtime';
      const run = runInstalledPlatformCommand({
        givenOptions: {
          yes: true,
          'runtime-logs': 'minimal',
          'storage-location': 'weur',
          runtime,
        },
        subcommand: 'repair',
        selector: state.manifest!.id,
        plan: false,
        runtime,
        yes: true,
      });

      await (stop === 'a failure' ? expect(run).rejects.toThrow('The upload failed.') : run);

      expect(printed.split('\n')).toContainEqual(
        expect.stringMatching(
          new RegExp(
            `Continue with: void platform repair ${state.manifest!.id} --yes --runtime-logs minimal --storage-location weur --runtime ${runtime}$`,
          ),
        ),
      );
      expect(printed.split('void platform repair')).toHaveLength(2);
    },
  );

  it.each([false, true])(
    'plans an upgrade with management authority instead of its runtime token (environment override: %s)',
    async (override) => {
      vi.stubEnv('CLOUDFLARE_API_TOKEN', override ? 'explicit-manager' : '');
      state.requiredGatewayToken = override ? 'explicit-manager' : 'saved-manager';
      vi.mocked(readInstallationRecoverySecrets).mockReturnValue({
        databaseUrl: 'postgres://database',
        managementApiToken: 'saved-manager',
        cloudflareApiToken: 'runtime-without-ai-gateway',
      });
      const original = vi.mocked(createPlatformInstallPlan).getMockImplementation()!;
      vi.mocked(createPlatformInstallPlan).mockImplementationOnce(async (...args) => {
        await args[0].listAiGateways(args[1].accountId);
        return original(...args);
      });
      await upgrade();
      expect(state.clientTokens).toEqual([state.requiredGatewayToken]);
      expect(installPlatform).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.objectContaining({ operatorApiToken: state.requiredGatewayToken }),
      );
      expect(state.events).toContain('installer-finish');
      expect(state.createSecrets).toHaveBeenCalledWith(
        expect.objectContaining({
          checkpoint: expect.objectContaining({ managementApiToken: 'saved-manager' }),
        }),
      );
    },
  );

  it.each(['account', 'workers', 'r2'] as const)(
    'rejects denied %s access before taking locks or changing installation state',
    async (resource) => {
      state.manifest = recordInstallationResource(
        state.manifest!,
        {
          configHash: 'hash',
          id: 'assets',
          key: 'assets-r2',
          kind: 'r2-bucket',
          name: 'assets',
          ownership: 'created',
          state: 'ready',
        },
        '2026-09-14T00:00:03.000Z',
      );
      const check =
        resource === 'account'
          ? state.listAccounts
          : resource === 'workers'
            ? state.listWorkerNames
            : state.request;
      check.mockRejectedValueOnce(new PlatformCloudflareApiError('Authentication error', 403));
      await expect(upgrade()).rejects.toThrow('HTTP 403');
      expect(acquirePlatformLifecycleLock).not.toHaveBeenCalled();
      expect(acquirePlatformDatabaseLifecycleLock).not.toHaveBeenCalled();
      expect(writeInstallationManifest).not.toHaveBeenCalled();
      expect(createPlatformInstallPlan).not.toHaveBeenCalled();
      expect(installPlatform).not.toHaveBeenCalled();
      expect(state.progress.start).not.toHaveBeenCalledWith('Upgrading the platform');
      expect(note).not.toHaveBeenCalled();
    },
  );

  describe('naming the Cloudflare credential', () => {
    const planReadsAiGateway = () => {
      const original = vi.mocked(createPlatformInstallPlan).getMockImplementation()!;
      vi.mocked(createPlatformInstallPlan).mockImplementationOnce(async (...args) => {
        await args[0].listAiGateways(args[1].accountId);
        return original(...args);
      });
    };

    it('labels the operator client with the variable that held its token', async () => {
      vi.stubEnv('CLOUDFLARE_API_TOKEN', '');
      vi.stubEnv('CF_API_TOKEN', 'legacy-manager');
      await upgrade({ plan: true });
      expect(state.clientCredentials[0]).toEqual({
        role: 'management',
        source: 'environment',
        environmentVariable: 'CF_API_TOKEN',
      });
    });

    it('names both CF_API_TOKEN and every missing permission before taking locks', async () => {
      vi.stubEnv('CLOUDFLARE_API_TOKEN', '');
      vi.stubEnv('CF_API_TOKEN', 'legacy-manager');
      state.manifest = recordInstallationResource(
        state.manifest!,
        {
          configHash: 'hash',
          id: 'assets',
          key: 'assets-r2',
          kind: 'r2-bucket',
          name: 'assets',
          ownership: 'created',
          state: 'ready',
        },
        '2026-09-14T00:00:03.000Z',
      );
      state.listWorkerNames.mockRejectedValueOnce(
        new PlatformCloudflareApiError('Authentication error', 403),
      );
      state.request.mockRejectedValueOnce(
        new PlatformCloudflareApiError('Authentication error', 403),
      );
      const failure = await upgrade().then(expectedRejection, (error: unknown) => error);
      assert.instanceOf(failure, Error);
      expect(failure.message).toContain(
        'Cloudflare denied the management token from CF_API_TOKEN:\n- Account → Workers → Admin (HTTP 403; Cloudflare Workers access)\n- Account → Workers R2 Storage → Edit (HTTP 403; R2 bucket "assets")',
      );
      expect(acquirePlatformLifecycleLock).not.toHaveBeenCalled();
      expect(installPlatform).not.toHaveBeenCalled();
    });

    it.each([
      ['upgrade', 'saved', 'runtime token saved on this machine'],
      ['repair', 'saved', 'runtime token saved on this machine'],
      ['upgrade', 'environment', 'runtime token from VOID_PLATFORM_RUNTIME_CLOUDFLARE_API_TOKEN'],
    ] as const)(
      'under browser login, %s names the %s runtime token that AI Gateway used',
      async (subcommand, source, name) => {
        vi.stubEnv('CLOUDFLARE_API_TOKEN', '');
        state.operatorCredential = { source: 'oauth', token: 'browser-login' };
        if (source === 'environment') {
          vi.stubEnv('VOID_PLATFORM_RUNTIME_CLOUDFLARE_API_TOKEN', 'env-runtime');
        }
        vi.mocked(readInstallationRecoverySecrets).mockReturnValue({
          databaseUrl: 'postgres://database',
          cloudflareApiToken: 'saved-runtime',
        });
        planReadsAiGateway();
        const failure = await runInstalledPlatformCommand({
          givenOptions: {},
          subcommand,
          selector: state.manifest!.id,
          plan: false,
          runtime: '',
          yes: true,
        }).then(expectedRejection, (error: unknown) => error as PlatformCloudflareApiError);
        expect(failure).toBeInstanceOf(PlatformCloudflareApiError);
        expect(failure.status).toBe(401);
        expect(failure.message).toContain(
          `Browser login cannot use AI Gateway, so Void used the ${name} for it. Fix the runtime token (VOID_PLATFORM_RUNTIME_CLOUDFLARE_API_TOKEN), or set CLOUDFLARE_API_TOKEN to a management token with Account → AI Gateway → Edit.`,
        );
        expect(failure.message).toContain(
          'Set VOID_PLATFORM_RUNTIME_CLOUDFLARE_API_TOKEN to a valid runtime token',
        );
        // The 401 is the runtime token's, not browser login's.
        expect(failure.message).not.toContain('Void used the Cloudflare browser login');
        expect(failure.message).not.toContain('Set CLOUDFLARE_API_TOKEN to a valid');
        expect(failure.message).not.toContain('runtime-');
        expect(installPlatform).not.toHaveBeenCalled();
        expect(writeInstallationManifest).not.toHaveBeenCalled();
      },
    );
  });

  it('includes shared email configuration when planning an upgrade', async () => {
    vi.stubEnv('VOID_EMAIL_SHARED_ZONE_ID', 'mail-zone');
    vi.stubEnv('VOID_EMAIL_SENDER_DOMAIN', 'mail.example.com');
    await upgrade({ plan: true });
    expect(createPlatformInstallPlan).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        emailSharedZoneId: 'mail-zone',
        emailSenderDomain: 'mail.example.com',
      }),
      expect.anything(),
      expect.anything(),
    );
  });

  it.each(['upgrade', 'repair'] as const)(
    'passes an explicitly configured dashboard origin through %s planning',
    async (subcommand) => {
      await runInstalledPlatformCommand({
        givenOptions: {},
        subcommand,
        selector: state.manifest!.id,
        plan: true,
        runtime: '',
        yes: true,
        dashboardUrl: 'https://dash.example.org:8443',
      });
      expect(createPlatformInstallPlan).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ dashboardUrl: 'https://dash.example.org:8443' }),
        expect.anything(),
        expect.anything(),
      );
    },
  );

  it('passes only validated binding targets to the upgrade plan', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'void-bindings-'));
    const bindings = join(folder, 'approved.json');
    const request = {
      givenOptions: {},
      subcommand: 'upgrade' as const,
      selector: state.manifest!.id,
      plan: false,
      runtime: '',
      yes: true,
      bindings,
    };
    try {
      await writeFile(bindings, '[{"name":"repository","service":"bridge","value":"invalid"}]');
      await expect(runInstalledPlatformCommand(request)).rejects.toThrow(
        /Never supply secret values/,
      );
      expect(installPlatform).not.toHaveBeenCalled();
      await writeFile(bindings, '[{"name":"repository","service":"bridge"}]');
      await runInstalledPlatformCommand(request);
      expect(createPlatformInstallPlan).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          projectBindings: [{ id: expect.any(String), name: 'repository', service: 'bridge' }],
        }),
        expect.anything(),
        expect.objectContaining({ allowBindingsChange: true }),
      );
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  });

  it('forwards the storage location setting to the upgrade plan', async () => {
    await runInstalledPlatformCommand({
      givenOptions: {},
      subcommand: 'upgrade',
      selector: state.manifest!.id,
      plan: false,
      runtime: '',
      yes: true,
      storageLocation: 'apac',
    });
    expect(createPlatformInstallPlan).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ storageLocation: 'apac' }),
      expect.anything(),
      expect.objectContaining({ allowStorageLocationChange: true }),
    );
  });

  it.each([
    ['storage location', { storageLocation: 'apac' }],
    ['runtime logs', { runtimeLogs: 'minimal' }],
    ['storage location and runtime logs', { storageLocation: 'apac', runtimeLogs: 'minimal' }],
  ] as const)('replans an interrupted %s upgrade with the same inputs', async (_, change) => {
    // Recovering a cutover that staged a new Worker replans through the real
    // planner, which must accept every change the upgrade is applying.
    const actual = await vi.importActual<typeof import('../../src/cli/platform-plan.ts')>(
      '../../src/cli/platform-plan.ts',
    );
    const planningClient = {
      listAccounts: async () => [{ id: 'account', name: 'Account' }],
      getWorkersSubdomain: async () => 'example',
      hasActiveCertificateForHostname: async () => true,
      getKvValue: async () => null,
      listAiGateways: async () => [],
      findZone: async () => ({ id: 'zone', name: 'example.com', status: 'active' }),
      findZoneForHostname: async () => null,
      listDnsRecords: async () => [],
      getR2Object: async () => null,
      getWorkerPlainTextBindings: async () => ({}),
      listKvNamespaces: async () => [],
      listR2Buckets: async () => [],
      listQueues: async () => [],
      listDispatchNamespaces: async () => [],
      listHyperdriveConfigs: async () => [],
      listWorkerNames: async () => [],
      listWorkerDomains: async () => [],
      listWorkerRoutes: async () => [],
    };
    let replanned: ReadonlyArray<PlatformInstallPlanAction> | undefined;
    vi.mocked(installPlatform).mockImplementationOnce(async (_plan, _secrets, existing, deps) => {
      vi.mocked(createPlatformInstallPlan).mockImplementationOnce(
        (_client, input, manifest, options) =>
          actual.createPlatformInstallPlan(planningClient as never, input, manifest, options),
      );
      replanned = await deps.replanWorkers!(existing!);
      return {
        manifest: existing!,
        waitingForDns: false,
        waitingForSandboxDrain: false,
        zoneNameServers: [],
      };
    });

    await runInstalledPlatformCommand({
      givenOptions: {},
      subcommand: 'upgrade',
      selector: state.manifest!.id,
      plan: false,
      runtime: '',
      yes: true,
      ...change,
    });

    expect(replanned!.map((action) => `${action.kind}:${action.key}:${action.action}`)).toEqual([
      'worker:api-worker:create',
      'worker:proxy-worker:create',
      'worker:email-gateway-worker:create',
      'worker:tail-worker:create',
      'worker:dispatch-worker:create',
    ]);
  });

  it('rejects a runtime that would ignore a saved storage location before installation', async () => {
    state.manifest = {
      ...state.manifest!,
      deployment: { ...state.manifest!.deployment, storageLocationHint: 'apac', schemaVersion: 6 },
    };
    state.runtime = {
      ...state.runtime!,
      manifest: { ...state.runtime!.manifest, storageLocationHint: undefined },
    };
    await expect(upgrade()).rejects.toThrow('storage location hint');
    expect(installPlatform).not.toHaveBeenCalled();
  });

  describe('project Worker runtime logs', () => {
    const useMinimal = () => {
      state.manifest = {
        ...state.manifest!,
        deployment: { ...state.manifest!.deployment, runtimeLogs: 'minimal', schemaVersion: 5 },
      };
    };
    const patched = () =>
      state.patchScriptSettings.mock.calls.map(([account, namespace, script, settings]) => ({
        account,
        namespace,
        script,
        settings,
      }));

    it.each([
      ['upgrade', { runtimeLogs: 'minimal' as const }],
      ['repair', {}],
    ] as const)(
      'turns Workers Logs off on project Workers after %s while minimal',
      async (subcommand, extra) => {
        useMinimal();
        await runInstalledPlatformCommand({
          givenOptions: {},
          subcommand,
          selector: state.manifest!.id,
          plan: false,
          runtime: '',
          yes: true,
          ...extra,
        });
        const namespace = state.manifest!.deployment.resources.dispatchNamespace;
        expect(state.listNamespaceScripts).toHaveBeenCalledExactlyOnceWith('account', namespace);
        expect(patched()).toEqual(
          ['user-app-dpl', 'void-do-project-hash'].map((script) => ({
            account: 'account',
            namespace,
            script,
            settings: { observability: { enabled: false } },
          })),
        );
        expect(state.patchScriptSettings.mock.invocationCallOrder[0]).toBeGreaterThan(
          vi.mocked(installPlatform).mock.invocationCallOrder[0],
        );
        expect(log.warn).not.toHaveBeenCalled();
      },
    );

    it('leaves project Workers alone on a plain full-mode upgrade', async () => {
      await upgrade();
      expect(state.listNamespaceScripts).not.toHaveBeenCalled();
      expect(state.patchScriptSettings).not.toHaveBeenCalled();
    });

    it('turns Workers Logs back on when full mode is asked for', async () => {
      await runInstalledPlatformCommand({
        givenOptions: {},
        subcommand: 'upgrade',
        selector: state.manifest!.id,
        plan: false,
        runtime: '',
        yes: true,
        runtimeLogs: 'full',
      });
      expect(patched().map(({ settings }) => settings)).toEqual([
        {
          observability: { enabled: true, logs: { invocation_logs: true, head_sampling_rate: 1 } },
        },
        {
          observability: { enabled: true, logs: { invocation_logs: true, head_sampling_rate: 1 } },
        },
      ]);
    });

    it('warns with a repair hint when a project Worker cannot be updated', async () => {
      useMinimal();
      state.patchScriptSettings.mockRejectedValueOnce(new Error('boom'));
      await runInstalledPlatformCommand({
        givenOptions: {},
        subcommand: 'repair',
        selector: state.manifest!.id,
        plan: false,
        runtime: '',
        yes: true,
      });
      expect(log.warn).toHaveBeenCalledWith(
        expect.stringContaining(`Run \`void platform repair ${state.manifest!.id}\` to finish.`),
      );
    });
  });

  describe('on a platform that is newer than the CLI', () => {
    type InstallingArgs = Extract<
      Parameters<typeof runInstalledPlatformCommand>[0],
      { subcommand: 'upgrade' | 'repair' | 'disable' | 'enable' }
    >;
    const run = (args: Partial<InstallingArgs> = {}) =>
      runInstalledPlatformCommand({
        givenOptions: { plan: args.plan === true },
        subcommand: 'repair',
        selector: 'example-a1b2c3d4',
        plan: false,
        runtime: '',
        yes: false,
        ...args,
      });
    const useCli = (platformVersion: string) => {
      const runtime = state.runtime!;
      state.runtime = { ...runtime, manifest: { ...runtime.manifest, platformVersion } };
    };
    /** Someone else upgraded the platform, so only the database has the new version. */
    const upgradeElsewhere = (change: Partial<PlatformInstallationManifest> = {}) => {
      state.localManifest = { ...state.manifest!, ...change, platformVersion: '1.21.1' };
      state.manifest = { ...state.manifest!, ...change, platformVersion: '1.22.0' };
    };
    const expectNothingChanged = () => {
      expect(createPlatformInstallPlan).not.toHaveBeenCalled();
      expect(installPlatform).not.toHaveBeenCalled();
      expect(writePendingInstallationSecrets).not.toHaveBeenCalled();
      expect(state.events.filter((event) => !event.endsWith('-release'))).toEqual([]);
    };

    beforeEach(() => {
      useCli('1.21.1');
      const runtime = { manifestSha256: 'd'.repeat(64), sourceRevision: null };
      state.manifest = { ...state.manifest!, runtime: { ...runtime, source: 'package' } };
    });

    it.each([
      { subcommand: 'upgrade', plan: false },
      { subcommand: 'upgrade', plan: true },
      { subcommand: 'repair', plan: false },
      { subcommand: 'repair', plan: true },
      { subcommand: 'enable', plan: false },
      { subcommand: 'enable', plan: true },
    ] as const)('fails before $subcommand changes anything (plan: $plan)', async (args) => {
      upgradeElsewhere(
        args.subcommand === 'enable' ? { desiredState: 'disabled', status: 'disabled' } : {},
      );
      await expect(run(args)).rejects.toThrow(
        `platform: This platform runs Void 1.22.0, but this CLI is 1.21.1. Run \`npx void@1.22.0 platform ${args.subcommand} example-a1b2c3d4${args.plan ? ' --plan' : ''}\`.`,
      );
      expectNothingChanged();
    });

    it('keeps the flags in the command to run', async () => {
      upgradeElsewhere();
      const givenOptions = { 'auth-config': './new login.json', plan: true, yes: true };
      await expect(run({ givenOptions, plan: true, yes: true })).rejects.toThrow(
        "Run `npx void@1.22.0 platform repair example-a1b2c3d4 --auth-config './new login.json' --plan --yes`.",
      );
      expectNothingChanged();
    });

    // A rollback also records its runtime as custom.
    it('prints no npx command for a platform installed with --runtime', async () => {
      upgradeElsewhere({
        runtime: { manifestSha256: 'd'.repeat(64), source: 'custom', sourceRevision: null },
      });
      await expect(run()).rejects.toThrow(
        new Error(
          "platform: This platform runs Void 1.22.0, but this CLI is 1.21.1. Run the command again with `--runtime` and the path to that version's runtime, or with a newer CLI.",
        ),
      );
      expectNothingChanged();
    });

    it('installs an older runtime that --runtime names', async () => {
      upgradeElsewhere();
      await run({ runtime: './runtime' });
      expect(installPlatform).toHaveBeenCalledOnce();
    });

    it.each([
      { installed: '1.21.1', cli: '1.21.1', fails: false },
      { installed: '1.21.1', cli: '1.22.0-beta.1', fails: false },
      { installed: '1.22.0-beta.1', cli: '1.22.0', fails: false },
      { installed: '1.22.0', cli: '1.22.0-beta.1', fails: true },
      { installed: '1.22.0-beta.1', cli: '1.21.1', fails: true },
      { installed: '1.10.0', cli: '1.9.1', fails: true },
      { installed: 'development', cli: '1.21.1', fails: false },
      { installed: '1.22.0', cli: '0.0.0-pr.123', fails: false },
      { installed: '0.0.0-pr.123', cli: '1.21.1', fails: false },
    ])(
      'with $installed installed and CLI $cli, fails: $fails',
      async ({ installed, cli, fails }) => {
        useCli(cli);
        state.manifest = { ...state.manifest!, platformVersion: installed };
        if (fails) {
          await expect(run()).rejects.toThrow(
            `This platform runs Void ${installed}, but this CLI is ${cli}. ${installed.includes('-') ? 'Run the command again with `--runtime`' : `Run \`npx void@${installed} platform repair`}`,
          );
          expectNothingChanged();
        } else {
          await run();
          expect(installPlatform).toHaveBeenCalledOnce();
        }
      },
    );

    it('compares with the record on this computer when the database has none', async () => {
      state.manifest = { ...state.manifest!, platformVersion: '1.22.0' };
      state.readDatabaseManifest.mockResolvedValue(null);
      await expect(run({ plan: true })).rejects.toThrow('npx void@1.22.0 platform repair');
    });

    it.each(['upgrade', 'repair', 'enable'] as const)(
      'plans %s from the record in the database, without saving it',
      async (subcommand) => {
        upgradeElsewhere(
          subcommand === 'enable' ? { desiredState: 'disabled', status: 'disabled' } : {},
        );
        useCli('1.22.0');
        await run({ subcommand, plan: true });
        expect(vi.mocked(createPlatformInstallPlan).mock.calls[0]).toMatchObject([
          {},
          {},
          { platformVersion: '1.22.0' },
          { authoritativeProvisionIntents: true },
        ]);
        expect(note).toHaveBeenCalledWith(
          expect.stringContaining('Version: 1.22.0 → 1.22.0'),
          'Platform runtime',
        );
        expect(state.readDatabaseManifest).toHaveBeenCalledOnce();
        expect(state.readDatabaseManifest.mock.calls[0][3]).toEqual({
          connectionTimeoutMillis: 10_000,
          query_timeout: 10_000,
        });
        expect(writeInstallationManifest).not.toHaveBeenCalled();
      },
    );

    it('fails a plan when the database answers with an error', async () => {
      state.readDatabaseManifest.mockRejectedValue(
        new Error('platform: The PostgreSQL database ownership claim does not match.'),
      );
      await expect(run({ plan: true })).rejects.toThrow('ownership claim does not match');
      expect(createPlatformInstallPlan).not.toHaveBeenCalled();
      expect(log.warn).not.toHaveBeenCalled();
    });

    it('still plans when the database cannot be reached, and says so', async () => {
      const { PlatformDatabaseUnreachableError } =
        await import('../../src/cli/platform-installer.ts');
      state.readDatabaseManifest.mockRejectedValue(
        new PlatformDatabaseUnreachableError('platform: connection refused'),
      );
      await run({ plan: true });
      expect(createPlatformInstallPlan).toHaveBeenCalledOnce();
      expect(log.warn).toHaveBeenCalledWith(
        'platform: connection refused\nThis plan uses the installation record on this computer. It can be out of date if someone else changed the platform.',
      );
    });

    const interrupted = (
      action: 'upgrade' | 'rollback',
      fromVersion: string,
      toVersion: string,
    ) => {
      const installed = state.manifest!;
      state.manifest = {
        ...installed,
        platformVersion: fromVersion,
        status: 'failed',
        operation: {
          id: 'interrupted-operation',
          fromVersion,
          toVersion,
          runtimeManifestSha256: state.runtime!.manifestSha256,
          action,
          phase: 'failed',
          startedAt: installed.updatedAt,
          updatedAt: installed.updatedAt,
        },
      };
    };

    it('resumes an interrupted upgrade to the version of the CLI', async () => {
      interrupted('upgrade', '1.20.0', '1.21.1');
      await run({ subcommand: 'upgrade' });
      expect(installPlatform).toHaveBeenCalledOnce();
    });

    it('does not finish an interrupted rollback with enable', async () => {
      interrupted('rollback', '1.22.0', '1.21.1');
      await expect(run({ subcommand: 'enable' })).rejects.toThrow(
        'npx void@1.22.0 platform enable',
      );
      expectNothingChanged();
    });

    it('resumes an interrupted rollback to an older version', async () => {
      const target = state.runtime!;
      const database = target.manifest.database;
      const source = {
        ...target,
        manifestSha256: 'e'.repeat(64),
        manifest: {
          ...target.manifest,
          platformVersion: '1.22.0',
          database: {
            ...database,
            rollbackSafeFrom: [{ platformVersion: '1.21.1', schemaDigest: database.schemaDigest }],
          },
        },
      };
      interrupted('rollback', '1.22.0', '1.21.1');
      state.manifest = {
        ...state.manifest!,
        databaseSchemaDigest: database.schemaDigest,
        runtime: {
          manifestSha256: source.manifestSha256,
          source: 'package',
          sourceRevision: null,
        },
      };
      vi.mocked(loadPlatformRuntime).mockReturnValueOnce(target).mockReturnValueOnce(source);
      await runInstalledPlatformCommand({
        givenOptions: {},
        subcommand: 'rollback',
        selector: 'example-a1b2c3d4',
        plan: false,
        runtime: './earlier',
        fromRuntime: '',
        yes: true,
      });
      expect(installPlatform).toHaveBeenCalledOnce();
    });
  });

  describe('rolling back past custom domain routes', () => {
    const rollback = (plan: boolean, unreachable?: Error) => {
      const installed = state.runtime!;
      const { database } = installed.manifest;
      const {
        customDomainRoutes: _routes,
        projectDomains: _domains,
        ...withoutRoutes
      } = installed.manifest;
      const target = { ...installed, manifest: { ...withoutRoutes, platformVersion: '1.21.1' } };
      const source = {
        ...installed,
        manifestSha256: 'e'.repeat(64),
        manifest: {
          ...installed.manifest,
          platformVersion: '1.22.0',
          database: {
            ...database,
            rollbackSafeFrom: [{ platformVersion: '1.21.1', schemaDigest: database.schemaDigest }],
          },
        },
      };
      state.manifest = {
        ...state.manifest!,
        platformVersion: '1.22.0',
        databaseSchemaDigest: database.schemaDigest,
        runtime: { manifestSha256: source.manifestSha256, source: 'package', sourceRevision: null },
      };
      if (unreachable) {
        state.readDatabaseManifest.mockRejectedValue(unreachable);
      } else {
        state.readDatabaseManifest.mockResolvedValue(state.manifest);
      }
      vi.mocked(loadPlatformRuntime).mockReturnValueOnce(target).mockReturnValueOnce(source);
      return runInstalledPlatformCommand({
        givenOptions: {},
        subcommand: 'rollback',
        selector: state.manifest.id,
        plan,
        runtime: './earlier',
        fromRuntime: '',
        yes: true,
      });
    };

    it('fails in the plan too while a removed domain is not checked', async () => {
      const left = new Error('platform: The platform still has to check the Workers routes');
      state.assertPlanRollbackSafe.mockRejectedValueOnce(left);
      await expect(rollback(true)).rejects.toThrow(left);
      expect(state.assertPlanRollbackSafe.mock.lastCall?.at(-1)).toEqual([
        'customDomainRoutes',
        'projectDomains',
      ]);
      expect(acquirePlatformDatabaseLifecycleLock).not.toHaveBeenCalled();

      state.assertRollbackSafe.mockRejectedValueOnce(left);
      await expect(rollback(false)).rejects.toThrow(left);
      expect(state.assertRollbackSafe).toHaveBeenCalledExactlyOnceWith([
        'customDomainRoutes',
        'projectDomains',
      ]);
      expect(installPlatform).not.toHaveBeenCalled();
    });

    it('says in a plan without the database that this is not checked', async () => {
      const { PlatformDatabaseUnreachableError } =
        await import('../../src/cli/platform-installer-database.ts');
      await rollback(true, new PlatformDatabaseUnreachableError('platform: connection refused'));
      expect(state.assertPlanRollbackSafe).not.toHaveBeenCalled();
      expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('The rollback checks it.'));
    });
  });

  it('borrows database preparation from the held lifecycle lock', async () => {
    await upgrade();

    expect(state.events).toEqual([
      'installer-start',
      `prepare:${state.runtime!.manifest.database.schemaDigest}`,
      'installer-finish',
      'outer-release',
      'local-release',
    ]);
    expect(state.progress.start).toHaveBeenCalledWith('Upgrading the platform');
    expect(state.progress.message).toHaveBeenCalledWith('Deploying the api service');
    expect(state.progress.message).toHaveBeenCalledWith('Verifying the enabled platform');
    expect(state.progress.stop).toHaveBeenCalledExactlyOnceWith('Platform upgrade complete.');
    expect(state.progress.error).not.toHaveBeenCalled();
    expect(state.progress.stop.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(printSuccess).mock.invocationCallOrder[0],
    );
  });

  it('forwards an explicitly restored complete project-secret keyring during repair', async () => {
    const keysJson = JSON.stringify({
      v1: Buffer.alloc(32, 1).toString('base64'),
      v2: Buffer.alloc(32, 2).toString('base64'),
    });
    process.env.VOID_PLATFORM_PROJECT_SECRET_ACTIVE_KEY_VERSION = 'v2';
    process.env.VOID_PLATFORM_PROJECT_SECRET_KEYS_JSON = keysJson;

    await runInstalledPlatformCommand({
      givenOptions: {},
      plan: false,
      runtime: '',
      selector: state.manifest!.id,
      subcommand: 'repair',
      yes: true,
    });

    expect(state.createSecrets).toHaveBeenLastCalledWith(
      expect.objectContaining({
        projectSecretActiveKeyVersion: 'v2',
        projectSecretKeysJson: keysJson,
      }),
    );
    expect(state.progress.start).toHaveBeenCalledWith('Repairing the platform');
  });

  it('forwards the dedicated email key and recorded capability during maintenance', async () => {
    const emailSigningSecret = 'restored-email-signing-secret-material';
    vi.stubEnv('VOID_PLATFORM_EMAIL_SIGNING_SECRET', emailSigningSecret);
    state.manifest = {
      ...state.manifest!,
      deployment: createPlatformDeploymentManifest({
        ...state.manifest!.deployment,
        capabilities: { ...state.manifest!.deployment.capabilities, email: true },
        emailSenderDomain: 'mail.example.com',
        emailSharedZoneId: 'mail-zone',
      }),
    };

    await runInstalledPlatformCommand({
      givenOptions: {},
      plan: false,
      runtime: '',
      selector: state.manifest.id,
      subcommand: 'repair',
      yes: true,
    });

    expect(state.createSecrets).toHaveBeenLastCalledWith(
      expect.objectContaining({
        emailEnabled: true,
        emailSigningSecret,
        existingEmailEnabled: true,
      }),
    );
  });

  it('reports a refused upgrade preflight directly and releases both locks', async () => {
    const refusal = new Error('platform: PostgreSQL migration history is not an exact prefix.');
    state.preflightDatabaseUpgrade.mockImplementationOnce(async () => {
      state.events.push('preflight-refused');
      state.progress.clear.mockClear();
      throw refusal;
    });
    vi.mocked(installPlatform).mockImplementationOnce(async (_plan, _secrets, manifest, deps) => {
      const preflight = deps.upgradePreflightLock?.preflightDatabaseUpgrade;
      expect(preflight).toBe(state.preflightDatabaseUpgrade);
      await preflight?.(
        state.runtime!.directory,
        state.runtime!.manifest.database,
        manifest!,
        true,
      );
      return expectedRejection();
    });

    await expect(upgrade()).rejects.toBe(refusal);

    expect(state.events).toEqual(['preflight-refused', 'outer-release', 'local-release']);
    expect(writeInstallationManifest).not.toHaveBeenCalled();
    expect(writePendingInstallationSecrets).not.toHaveBeenCalled();
    expect(state.progress.clear).toHaveBeenCalledOnce();
    expect(state.progress.error).not.toHaveBeenCalled();
    expect(note).not.toHaveBeenCalledWith(expect.any(String), 'Recovery');
  });

  describe("with the company's own Access application", () => {
    const jwt = (expiry: number) =>
      `e30.${Buffer.from(JSON.stringify({ exp: expiry })).toString('base64url')}.signature`;
    const valid = jwt(Math.floor(Date.now() / 1000) + 900);
    const terminals = (['stdin', 'stdout', 'stderr'] as const).map(
      (name) => [name, process[name].isTTY] as const,
    );
    /** The hostnames that the health check requests. */
    const services = {
      api: () => `api.${state.platformDomain}`,
      proxy: () => `proxy.${state.platformDomain}`,
      dispatch: () => `void-platform-health.apps.${state.platformDomain}`,
      emailGateway: () =>
        `${state.manifest!.deployment.resources.emailGatewayWorker}.workers.dev.workers.dev`,
    };
    type Service = keyof typeof services;
    let platforms = 0;
    let protectedServices: ReadonlyArray<Service> = [];
    /** Access returns this for a rejected service token. */
    let rejectedTokenStatus = 302;

    beforeEach(() => {
      vi.stubEnv('VOID_ACCESS_CREDENTIALS', '');
      vi.stubEnv('VOID_ACCESS_ORIGIN', '');
      // Sign-ins are remembered per origin while the process runs.
      state.platformDomain = `access-${++platforms}.example.com`;
      state.cloudflared.mockReset().mockReturnValue({ status: 1, stdout: '' });
      state.accessSignIns.clear();
      protectedServices = ['api', 'proxy', 'dispatch'];
      rejectedTokenStatus = 302;
      const { deployment } = state.manifest!;
      state.manifest = {
        ...state.manifest!,
        deployment: {
          ...deployment,
          application: createPlatformDeploymentManifest({
            ...deployment,
            application: {
              baseDomain: `apps.${state.platformDomain}`,
              zoneName: state.platformDomain,
            },
          }).application,
        },
        endpoints: {
          apiUrl: `https://${services.api()}`,
          dashboardUrl: null,
          proxyUrl: `https://${services.proxy()}`,
        },
      };
      setTerminal(false);
      vi.stubGlobal('fetch', vi.fn(platformBehindAccess));
      vi.mocked(installPlatform).mockImplementationOnce(checkHealthAfterDeploy);
    });
    afterEach(() => {
      state.platformDomain = 'example.com';
      vi.mocked(installPlatform).mockReset().mockImplementation(installPlatformStub);
      for (const [name, value] of terminals) {
        Object.defineProperty(process[name], 'isTTY', { configurable: true, value });
      }
    });

    function setTerminal(interactive: boolean) {
      for (const name of ['stdin', 'stderr'] as const) {
        Object.defineProperty(process[name], 'isTTY', { configurable: true, value: interactive });
      }
      Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: false });
    }

    /** A healthy platform. Access redirects a request to a protected service without a sign-in. */
    async function platformBehindAccess(input: string | URL | Request, init?: RequestInit) {
      const { hostname } = new URL(String(input));
      const headers = new Headers(init?.headers);
      if (
        protectedServices.some((service) => services[service]() === hostname) &&
        headers.get('cf-access-token') !== valid &&
        headers.get('CF-Access-Client-Secret') !== 'accepted-secret'
      ) {
        return headers.has('CF-Access-Client-Id') && rejectedTokenStatus !== 302
          ? new Response('Forbidden', { status: rejectedTokenStatus })
          : new Response(null, {
              status: 302,
              headers: { Location: 'https://team.cloudflareaccess.com/cdn-cgi/access/login/x' },
            });
      }
      return Response.json({
        installationId: state.manifest!.id,
        platformVersion: state.runtime!.manifest.platformVersion,
        emailProtocolVersion: 1,
      });
    }

    /** The part of the installer that runs after the new Workers are deployed. */
    const checkHealthAfterDeploy: typeof installPlatform = async (plan, secrets, manifest) => {
      const live = await state.readAuthenticationState();
      activateInstallationAccessCredentials({
        plan: live
          ? {
              ...plan,
              deployment: mergePlatformLiveAuthenticationDeployment(plan.deployment, live),
            }
          : plan,
        secrets,
      });
      const urls = platformHealthCheckUrls(plan, manifest!, state.runtime!.manifest);
      if (urls) {
        await verifyPlatformHealth(
          urls,
          manifest!.id,
          state.runtime!.manifest.platformVersion,
          0,
          'probe-token',
          platformBehindAccess,
        );
      }
      return {
        manifest: manifest!,
        waitingForDns: false,
        waitingForSandboxDrain: false,
        zoneNameServers: [],
      };
    };

    const saveSignIns = (token: string) => {
      for (const service of protectedServices) {
        state.accessSignIns.set(platformCredentialAccount(`https://${services[service]()}`), token);
      }
    };
    /** `cloudflared` prints a token for an origin after a sign-in to it in the browser. */
    const signInWithBrowser = () => {
      const signedIn = new Set<string>();
      state.cloudflared.mockImplementation((_command: string, args: Array<string>) => {
        const origin = args.at(-1)!.replace('-app=', '');
        if (args[1] === 'login') {
          signedIn.add(origin);
        }
        return signedIn.has(origin) ? { status: 0, stdout: valid } : { status: 1, stdout: '' };
      });
      return signedIn;
    };
    const maintain = (subcommand: 'upgrade' | 'repair' | 'enable' | 'rollback') => {
      const command = {
        givenOptions: {},
        selector: state.manifest!.id,
        plan: false,
        runtime: '',
        yes: true,
      };
      if (subcommand === 'enable') {
        state.manifest = { ...state.manifest!, desiredState: 'disabled', status: 'disabled' };
      }
      if (subcommand !== 'rollback') {
        return runInstalledPlatformCommand({ ...command, subcommand });
      }
      const target = state.runtime!;
      const { database, platformVersion } = target.manifest;
      const installed = {
        ...target,
        manifestSha256: 'f'.repeat(64),
        manifest: {
          ...target.manifest,
          database: {
            ...database,
            rollbackSafeFrom: [{ platformVersion, schemaDigest: database.schemaDigest }],
          },
        },
      };
      state.manifest = {
        ...state.manifest!,
        databaseSchemaDigest: database.schemaDigest,
        platformVersion,
        runtime: {
          manifestSha256: installed.manifestSha256,
          source: 'package',
          sourceRevision: null,
        },
      };
      vi.mocked(loadPlatformRuntime).mockReturnValueOnce(target).mockReturnValueOnce(installed);
      return runInstalledPlatformCommand({ ...command, subcommand, fromRuntime: 'installed' });
    };
    const expectNoChange = () => {
      expect(installPlatform).not.toHaveBeenCalled();
      expect(writeInstallationManifest).not.toHaveBeenCalled();
      expect(writePendingInstallationSecrets).not.toHaveBeenCalled();
      // Nothing wrote the key that pauses traffic.
      expect(state.events).toEqual(['outer-release', 'local-release']);
    };

    it.each(['upgrade', 'repair', 'enable', 'rollback'] as const)(
      'uses the saved sign-ins for the health checks of %s',
      async (subcommand) => {
        saveSignIns(valid);

        await maintain(subcommand);

        expect(installPlatform).toHaveBeenCalledOnce();
        expect(state.cloudflared).not.toHaveBeenCalled();
      },
    );

    it.each(['upgrade', 'repair', 'enable', 'rollback'] as const)(
      'stops %s before it changes anything without a sign-in and without a terminal',
      async (subcommand) => {
        await expect(maintain(subcommand)).rejects.toThrow(
          `requires a sign-in for https://${services.api()}. Run this command in a terminal to sign in, or set VOID_ACCESS_CREDENTIALS with an entry for https://${services.api()}. See https://void.cloud/guide/platform/installation/maintenance#company-access`,
        );

        expectNoChange();
      },
    );

    it('signs in once to each protected hostname with the browser and finishes', async () => {
      setTerminal(true);
      const signedIn = signInWithBrowser();

      await maintain('upgrade');

      const origins = protectedServices.map((service) => `https://${services[service]()}`);
      expect([...signedIn]).toEqual(origins);
      expect(state.cloudflared.mock.calls.filter(([, args]) => args[1] === 'login')).toHaveLength(
        origins.length,
      );
      expect(installPlatform).toHaveBeenCalledOnce();
    });

    it.each(['proxy', 'dispatch', 'emailGateway'] as const)(
      'stops before it changes anything when only the %s hostname needs a sign-in',
      async (service) => {
        protectedServices = [service];
        if (service === 'emailGateway') {
          const { deployment } = state.manifest!;
          state.manifest = {
            ...state.manifest!,
            deployment: {
              ...deployment,
              capabilities: { ...deployment.capabilities, email: true },
            },
          };
        }

        await expect(maintain('upgrade')).rejects.toThrow(
          `requires a sign-in for https://${services[service]()}.`,
        );

        expectNoChange();
      },
    );

    const setServiceToken = (secret: string) => {
      vi.stubEnv(
        'VOID_ACCESS_CREDENTIALS',
        JSON.stringify(
          Object.fromEntries(
            protectedServices.map((service) => [
              `https://${services[service]()}`,
              { CF_ACCESS_CLIENT_ID: 'id', CF_ACCESS_CLIENT_SECRET: secret },
            ]),
          ),
        ),
      );
    };

    it.each(
      ([302, 401, 403] as const).flatMap((status) =>
        (['upgrade', 'repair', 'enable'] as const).map((subcommand) => ({ status, subcommand })),
      ),
    )(
      'stops $subcommand before it changes anything when Access returns $status for the service token',
      async ({ status, subcommand }) => {
        rejectedTokenStatus = status;
        setServiceToken('old-secret');

        await expect(maintain(subcommand)).rejects.toThrow(
          status === 302
            ? `Cloudflare Access rejected the service token in VOID_ACCESS_CREDENTIALS for https://${services.api()}. Check its ID and secret, and check that a Service Auth policy allows it.`
            : `https://${services.api()}/health returned HTTP ${status} to the service token in VOID_ACCESS_CREDENTIALS. If Cloudflare Access protects it, check the token's ID and secret, and check that a Service Auth policy allows it.`,
        );

        expectNoChange();
      },
    );

    it.each([
      ['a 503', async () => new Response('unavailable', { status: 503 })],
      ['a timeout', () => Promise.reject(new DOMException('timed out', 'TimeoutError'))],
    ])(
      'stops when the proxy rejects the service token once and then has %s',
      async (_case, later) => {
        protectedServices = ['proxy'];
        rejectedTokenStatus = 403;
        setServiceToken('old-secret');
        let rejections = 0;
        vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
          if (new URL(input).hostname === services.proxy() && ++rejections > 1) {
            return later();
          }
          return platformBehindAccess(input, init);
        });

        await expect(maintain('upgrade')).rejects.toThrow(
          `https://${services.proxy()}/health returned HTTP 403 to the service token in VOID_ACCESS_CREDENTIALS.`,
        );

        expect(rejections).toBe(1);
        expectNoChange();
      },
    );

    it('signs in when Access asks for it once and the platform is unavailable after that', async () => {
      protectedServices = ['proxy'];
      let requests = 0;
      vi.stubGlobal('fetch', async (input: string, init?: RequestInit) =>
        new URL(input).hostname === services.proxy() && ++requests > 1
          ? new Response('unavailable', { status: 503 })
          : platformBehindAccess(input, init),
      );

      await expect(maintain('upgrade')).rejects.toThrow(
        `requires a sign-in for https://${services.proxy()}.`,
      );

      expect(requests).toBe(1);
      expectNoChange();
    });

    describe('when the saved installation differs from the database', () => {
      /** `void platform config auth protection` changes the database, not the saved deployment. */
      const setProtection = (protectedByAccess: boolean) => {
        state.readAuthenticationState.mockResolvedValue({
          enabledProviders: [],
          protectedByAccess,
          sessionsRequired: true,
        });
        const { deployment } = state.manifest!;
        state.manifest = {
          ...state.manifest!,
          deployment: createPlatformDeploymentManifest({
            ...deployment,
            authentication: {
              ...deployment.authentication,
              configurable: true,
              ...(protectedByAccess ? {} : { accessProtection: true }),
            },
          }),
        };
      };
      const saveServiceToken = (secret: string, proxySecret = secret) => {
        const credentials = (value: string) => ({
          CF_ACCESS_CLIENT_ID: 'id',
          CF_ACCESS_CLIENT_SECRET: value,
        });
        const accessCredentialsJson = JSON.stringify({
          [`https://${services.api()}`]: credentials(secret),
          [`https://${services.proxy()}`]: credentials(proxySecret),
        });
        state.createSecrets.mockReturnValue({ accessCredentialsJson });
        return accessCredentialsJson;
      };

      it.each(['upgrade', 'repair', 'enable', 'rollback'] as const)(
        'finishes %s with VOID_ACCESS_CREDENTIALS after protection was disabled and the saved token expired',
        async (subcommand) => {
          protectedServices = ['api', 'proxy'];
          setProtection(false);
          saveServiceToken('old-secret');
          setServiceToken('accepted-secret');

          await maintain(subcommand);

          expect(installPlatform).toHaveBeenCalledOnce();
          expect(state.cloudflared).not.toHaveBeenCalled();
        },
      );

      it.each([jwt(0), jwt(4_000_000_000)])(
        'uses the saved token when a user sign-in is rejected (%s)',
        async (token) => {
          protectedServices = ['api', 'proxy'];
          setProtection(false);
          saveServiceToken('accepted-secret');
          vi.stubEnv(
            'VOID_ACCESS_CREDENTIALS',
            JSON.stringify({
              [`https://${services.api()}`]: { CF_ACCESS_TOKEN: token },
            }),
          );

          await maintain('upgrade');

          expect(installPlatform).toHaveBeenCalledOnce();
          expect(state.cloudflared).not.toHaveBeenCalled();
        },
      );

      it('keeps an accepted user sign-in ahead of an old service token', async () => {
        protectedServices = ['api'];
        setProtection(false);
        saveServiceToken('old-secret');
        vi.stubEnv(
          'VOID_ACCESS_CREDENTIALS',
          JSON.stringify({
            [`https://${services.api()}`]: { CF_ACCESS_TOKEN: valid },
          }),
        );
        await maintain('upgrade');
        expect(installPlatform).toHaveBeenCalledOnce();
      });

      it('does not fall back after Access rejects an explicit service token', async () => {
        protectedServices = ['api'];
        setProtection(false);
        saveServiceToken('accepted-secret');
        setServiceToken('old-secret');
        await expect(maintain('upgrade')).rejects.toThrow(
          'rejected the service token in VOID_ACCESS_CREDENTIALS',
        );
        expectNoChange();
      });

      it('uses the saved token for an address without an entry in VOID_ACCESS_CREDENTIALS', async () => {
        protectedServices = ['api'];
        setServiceToken('accepted-secret');
        protectedServices = ['api', 'proxy'];
        setProtection(false);
        saveServiceToken('old-secret', 'accepted-secret');

        await maintain('upgrade');

        expect(installPlatform).toHaveBeenCalledOnce();
      });

      it('uses the saved token before VOID_ACCESS_CREDENTIALS while protection is on', async () => {
        protectedServices = ['api', 'proxy'];
        setProtection(true);
        setServiceToken('old-secret');
        saveServiceToken('accepted-secret');

        await maintain('upgrade');

        expect(installPlatform).toHaveBeenCalledOnce();
      });

      it.each([302, 403] as const)(
        'says that Access rejected the token saved with the installation (HTTP %i)',
        async (status) => {
          protectedServices = ['api', 'proxy'];
          rejectedTokenStatus = status;
          setProtection(false);
          saveServiceToken('old-secret');

          const origin = `https://${services.api()}`;
          const setEntry = `et VOID_ACCESS_CREDENTIALS with an entry for ${origin}. See https://void.cloud/guide/platform/installation/maintenance#company-access`;
          await expect(maintain('upgrade')).rejects.toThrow(
            status === 302
              ? `Cloudflare Access rejected the service token saved with the installation for ${origin}. S${setEntry}`
              : `${origin}/health returned HTTP 403 to the service token saved with the installation. If Cloudflare Access protects it, s${setEntry}`,
          );

          expectNoChange();
        },
      );

      it('turns off project Zero Trust with VOID_ACCESS_CREDENTIALS in an uninstall', async () => {
        setProtection(false);
        setServiceToken('accepted-secret');
        vi.mocked(readInstallationRecoverySecrets).mockReturnValue({
          accessCredentialsJson: saveServiceToken('old-secret'),
          appAccessSetupToken: 'setup-token',
          databaseUrl: 'postgres://database',
        });
        state.readProjectZeroTrust.mockResolvedValueOnce({
          active: true,
          applications: [],
          destinations: [],
          unfinishedDeletions: [],
          usersExist: false,
        });
        const acquire = vi.mocked(acquirePlatformDatabaseLifecycleLock).getMockImplementation()!;
        vi.mocked(acquirePlatformDatabaseLifecycleLock).mockImplementationOnce(async (...args) =>
          Object.assign(await acquire(...args), {
            fenceProjectZeroTrust: async () => {},
            liftProjectZeroTrustFence: async () => {},
            lockProjectZeroTrust: async () => async () => {},
          }),
        );
        const request = vi.fn(async (_url: URL, _init: RequestInit) =>
          Response.json({ message: 'Stop here.' }, { status: 500 }),
        );
        vi.stubGlobal('fetch', request);

        await expect(
          runInstalledPlatformCommand({
            plan: false,
            purgeData: true,
            purgeResources: false,
            selector: state.manifest!.id,
            subcommand: 'uninstall',
            yes: true,
          }),
        ).rejects.toThrow('Stop here.');

        expect(new Headers(request.mock.calls[0][1].headers).get('CF-Access-Client-Secret')).toBe(
          'accepted-secret',
        );
      });

      it.each(['upgrade', 'repair', 'enable', 'rollback'] as const)(
        'finishes %s with the saved service token after protection was enabled',
        async (subcommand) => {
          protectedServices = ['api', 'proxy'];
          setProtection(true);
          saveServiceToken('accepted-secret');

          await maintain(subcommand);

          expect(installPlatform).toHaveBeenCalledOnce();
          expect(state.cloudflared).not.toHaveBeenCalled();
        },
      );

      it('sends the saved service token to an Access application of the company', async () => {
        protectedServices = ['api', 'proxy'];
        saveServiceToken('accepted-secret');

        await maintain('upgrade');

        expect(installPlatform).toHaveBeenCalledOnce();
        expect(state.cloudflared).not.toHaveBeenCalled();
      });

      it('stops before it changes anything when the company protects a platform whose protection was disabled', async () => {
        setProtection(false);

        await expect(maintain('upgrade')).rejects.toThrow(
          `requires a sign-in for https://${services.api()}.`,
        );

        expectNoChange();
      });
    });

    /** Headers arrive, and then the connection closes before the end of the body. */
    const brokenOff = (init: ResponseInit) =>
      new Response(
        new ReadableStream({
          start: (controller) => controller.error(new TypeError('terminated')),
        }),
        init,
      );

    it.each([200, 503])(
      'repairs a platform whose HTTP %i breaks off in the body',
      async (status) => {
        protectedServices = [];
        vi.stubGlobal('fetch', async () => brokenOff({ status }));

        await maintain('repair');

        expect(installPlatform).toHaveBeenCalledOnce();
      },
    );

    it.each([
      [302, 'Cloudflare Access rejected the service token in VOID_ACCESS_CREDENTIALS for'],
      [403, 'returned HTTP 403 to the service token'],
    ])(
      'stops for a rejected service token when the HTTP %i breaks off',
      async (status, message) => {
        setServiceToken('old-secret');
        vi.stubGlobal('fetch', async () =>
          brokenOff({
            status,
            headers: {
              Location: 'https://team.cloudflareaccess.com/cdn-cgi/access/login/x',
              Server: 'cloudflare',
              'Content-Type': 'text/html',
            },
          }),
        );

        await expect(maintain('repair')).rejects.toThrow(message);

        expectNoChange();
      },
    );

    it('uses an accepted service token for every address of the health check', async () => {
      rejectedTokenStatus = 403;
      setServiceToken('accepted-secret');

      await maintain('upgrade');

      expect(installPlatform).toHaveBeenCalledOnce();
      expect(state.cloudflared).not.toHaveBeenCalled();
    });

    /** Cloudflare returns its own errors as JSON to a request that asks for JSON. */
    const defaultDeny = (init?: RequestInit) =>
      new Headers(init?.headers).get('Accept')?.includes('application/json')
        ? Response.json(
            { status: 403, error_code: 1050, cloudflare_error: true },
            { status: 403, headers: { Server: 'cloudflare' } },
          )
        : new Response('<script>var b={errorCode: 1050};</script>', {
            status: 403,
            headers: { Server: 'cloudflare', 'Content-Type': 'text/html; charset=UTF-8' },
          });

    it('leaves Default-Deny to the health check when a service token is set', async () => {
      setServiceToken('accepted-secret');
      vi.stubGlobal('fetch', async (_input: string, init?: RequestInit) => defaultDeny(init));

      await maintain('upgrade');

      expect(installPlatform).toHaveBeenCalledOnce();
    });

    it.each(['upgrade', 'repair'] as const)(
      'finishes %s of a disabled platform without a sign-in',
      async (subcommand) => {
        state.manifest = { ...state.manifest!, desiredState: 'disabled', status: 'disabled' };

        await maintain(subcommand);

        expect(installPlatform).toHaveBeenCalledOnce();
        expect(fetch).not.toHaveBeenCalled();
      },
    );

    it('stops before it changes anything when the first custom API hostname needs a sign-in', async () => {
      protectedServices = ['api'];
      state.manifest = {
        ...state.manifest!,
        endpoints: { ...state.manifest!.endpoints, apiUrl: 'https://api.workers.dev' },
      };

      await expect(
        runInstalledPlatformCommand({
          givenOptions: {},
          controlPlaneDomain: services.api(),
          plan: false,
          runtime: '',
          selector: state.manifest.id,
          subcommand: 'upgrade',
          yes: true,
        }),
      ).rejects.toThrow(`requires a sign-in for https://${services.api()}.`);

      expectNoChange();
    });

    it('requests nothing before the first deployment of an unfinished installation', async () => {
      state.manifest = {
        ...state.manifest!,
        endpoints: { apiUrl: null, dashboardUrl: null, proxyUrl: null },
        status: 'failed',
      };
      vi.mocked(installPlatform).mockReset().mockImplementation(installPlatformStub);

      await maintain('repair');

      expect(installPlatform).toHaveBeenCalledOnce();
      expect(fetch).not.toHaveBeenCalled();
    });

    it('stops the command when Ctrl+C ends the sign-in', async () => {
      setTerminal(true);
      saveSignIns(jwt(Math.floor(Date.now() / 1000) + 600));
      state.cloudflared.mockImplementation((_command: string, args: Array<string>) =>
        args[1] === 'login'
          ? { status: null, signal: 'SIGINT', stdout: '' }
          : { status: 1, signal: null, stdout: '' },
      );

      await expect(maintain('upgrade')).rejects.toThrow('platform: Cancelled.');

      expect(state.cloudflared.mock.calls.map(([, args]) => (args as Array<string>)[1])).toEqual([
        'token',
        'login',
      ]);
      expectNoChange();
    });

    it('stops before it changes anything when Access rejects the new sign-in', async () => {
      setTerminal(true);
      signInWithBrowser();
      vi.stubGlobal('fetch', async () => platformBehindAccess(`https://${services.api()}`));

      await expect(maintain('upgrade')).rejects.toThrow('rejected the new sign-in');

      expectNoChange();
    });

    it.each([
      ['cannot be reached', () => Promise.reject(new TypeError('fetch failed'))],
      ['answers 500', async () => new Response('error', { status: 500 })],
      [
        'redirects somewhere else',
        async () =>
          new Response(null, { status: 302, headers: { Location: 'https://example.com/login' } }),
      ],
    ])('repairs a platform that %s', async (_case, answer) => {
      protectedServices = [];
      let open = 0;
      let mostOpen = 0;
      vi.stubGlobal('fetch', async () => {
        mostOpen = Math.max(mostOpen, ++open);
        await new Promise((resolve) => {
          setImmediate(resolve);
        });
        open--;
        return answer();
      });

      await maintain('repair');

      // One wait for all of them, also when none responds.
      expect(mostOpen).toBe(4);
      expect(installPlatform).toHaveBeenCalledOnce();
      expect(state.cloudflared).not.toHaveBeenCalled();
    });

    it('does not ask for a sign-in when Access was removed and the saved one expired', async () => {
      protectedServices = [];
      saveSignIns(jwt(1));

      await maintain('upgrade');

      expect(installPlatform).toHaveBeenCalledOnce();
      expect(state.cloudflared).not.toHaveBeenCalled();
    });
  });

  it('keeps enable recovery after an old Sandbox runtime is refused', async () => {
    const actual = await vi.importActual<typeof import('../../src/cli/platform-installer.ts')>(
      '../../src/cli/platform-installer.ts',
    );
    const manifest = state.manifest!;
    const disabled = {
      ...recordInstallationStep(
        manifest,
        { key: 'bootstrap-access:v1', completedAt: manifest.updatedAt, resultHash: 'bootstrap' },
        manifest.updatedAt,
      ),
      status: 'disabled' as const,
      desiredState: 'disabled' as const,
      safetyProtocols: { sandboxDrain: 3 as const, headerStrip: 1 as const },
    };
    state.manifest = disabled;
    state.runtime = {
      ...state.runtime!,
      manifest: {
        ...state.runtime!.manifest,
        safetyProtocols: { sandboxDrain: 0, headerStrip: 1 },
      },
    };
    state.createSecrets.mockReturnValue({ databaseUrl: 'postgres://database' });
    const checkpoint = vi.fn(async (_manifest: PlatformInstallationManifest) => {});
    const claimDatabase = vi.fn(async () => {});
    vi.mocked(acquirePlatformDatabaseLifecycleLock).mockResolvedValueOnce(
      Object.assign(state.releaseDatabase, {
        authoritativeManifest: disabled,
        checkpoint,
        readAuthenticationState: state.readAuthenticationState,
      }),
    );
    vi.mocked(installPlatform).mockImplementationOnce((plan, secrets, existing, dependencies) =>
      actual.installPlatform(plan, secrets, existing, { ...dependencies, claimDatabase }),
    );

    await expect(
      runInstalledPlatformCommand({
        givenOptions: {},
        subcommand: 'enable',
        selector: disabled.id,
        plan: false,
        runtime: '',
        yes: true,
      }),
    ).rejects.toThrow('predates the required sandbox-drain safety protocol');

    expect(claimDatabase).toHaveBeenCalledOnce();
    expect(
      vi
        .mocked(writePendingInstallationSecrets)
        .mock.calls.map(([, values]) => values.databaseClaimState),
    ).toEqual(['claiming', 'claimed']);
    expect(
      vi
        .mocked(writeInstallationManifest)
        .mock.calls.map(([value]) => [value.status, value.desiredState]),
    ).toEqual([
      ['disabled', 'enabled'],
      ['failed', 'enabled'],
    ]);
    expect(checkpoint).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ status: 'failed', desiredState: 'enabled' }),
    );
    expect(state.progress.error).toHaveBeenCalledWith('Platform enable failed.');
    expect(note).toHaveBeenCalledWith(expect.any(String), 'Recovery');
    expect(log.info).toHaveBeenCalledWith(
      `Continue with: void platform enable ${disabled.id}`,
      expect.anything(),
    );
    expect(state.releaseDatabase).toHaveBeenCalledOnce();
    expect(state.events.at(-1)).toBe('local-release');
  });

  it('shows upgrade recovery after a database re-claim fails with a saved credential update', async () => {
    const actual = await vi.importActual<typeof import('../../src/cli/platform-installer.ts')>(
      '../../src/cli/platform-installer.ts',
    );
    const { createPlatformInstallationSecrets } =
      await import('../../src/cli/platform-installer-secrets.ts');
    const registry = await vi.importActual<typeof import('../../src/cli/platform-registry.ts')>(
      '../../src/cli/platform-registry.ts',
    );
    const directory = await mkdtemp(join(tmpdir(), 'void-upgrade-claim-refusal-'));
    vi.stubEnv('VOID_PLATFORM_RECOVERY_KEY', Buffer.alloc(32, 7).toString('base64'));
    vi.stubEnv('VOID_PLATFORM_REGISTRY_DIR', directory);
    const manifest = state.manifest!;
    const installation = recordInstallationStep(
      manifest,
      { key: 'bootstrap-access:v1', completedAt: manifest.updatedAt, resultHash: 'bootstrap' },
      manifest.updatedAt,
    );
    state.manifest = installation;
    registry.writeInstallationManifest(installation, directory);
    const createSecretsInput = vi.fn<CreateSecrets>((input) =>
      createPlatformInstallationSecrets({ ...input, githubClientSecret: 'replacement' }),
    );
    state.createSecrets.mockImplementationOnce(createSecretsInput);
    vi.mocked(writePendingInstallationSecrets).mockImplementation(
      (saved, values, _dir, onWritten) => {
        registry.writePendingInstallationSecrets(saved, values, directory, onWritten);
      },
    );
    const refusal = new Error('too many clients already');
    const claimDatabase = vi.fn(async () => {
      throw refusal;
    });
    vi.mocked(installPlatform).mockImplementationOnce((plan, secrets, existing, dependencies) =>
      actual.installPlatform(plan, secrets, existing, { ...dependencies, claimDatabase }),
    );

    try {
      await expect(upgrade()).rejects.toBe(refusal);
      expect(claimDatabase).toHaveBeenCalledOnce();
      const pending = registry.readInstallationRecoverySecrets(installation, directory)!;
      expect(pending.databaseClaimState).toBe('failed');
      const retry = createPlatformInstallationSecrets({
        ...createSecretsInput.mock.calls[0][0],
        checkpoint: pending,
        githubClientSecret: '',
      });
      expect(retry.workerSecretUpdates).toEqual({});
      expect(retry.pendingWorkerSecretUpdateIntent?.updates).toEqual({
        GITHUB_CLIENT_SECRET: 'replacement',
      });
      expect(
        registry.platformWorkerSecretUpdateIntentState(
          installation,
          retry.pendingWorkerSecretUpdateIntent!,
        ),
      ).toBe('active');
      expect(writeInstallationManifest).not.toHaveBeenCalled();
      expect(state.progress.error).toHaveBeenCalledWith('Platform upgrade failed.');
      expect(log.info).toHaveBeenCalledWith(
        `Continue with: void platform upgrade ${installation.id} --yes`,
        expect.anything(),
      );
      expect(state.events).toEqual(['outer-release', 'local-release']);
    } finally {
      vi.mocked(writePendingInstallationSecrets).mockReset();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('releases the held lifecycle lock when database preparation fails', async () => {
    state.prepareDatabase.mockImplementationOnce(async () => {
      state.events.push('prepare:failed');
      throw new Error('migration failed');
    });

    await expect(upgrade()).rejects.toThrow('migration failed');

    expect(state.events).toEqual([
      'installer-start',
      'prepare:failed',
      'outer-release',
      'local-release',
    ]);
    expect(state.progress.error).toHaveBeenCalledExactlyOnceWith('Platform upgrade failed.');
    expect(log.info).toHaveBeenCalledWith(
      `Continue with: void platform upgrade ${state.manifest!.id} --yes`,
      expect.anything(),
    );
    expect(state.progress.stop).not.toHaveBeenCalled();
  });

  it('does not start deployment progress for a plan-only run', async () => {
    await upgrade({ plan: true, yes: false });
    expect(state.progress.start).not.toHaveBeenCalledWith('Upgrading the platform');
    expect(installPlatform).not.toHaveBeenCalled();
    expect(state.events).toEqual([]);
  });

  it.each(['upgrade', 'rollback', 'repair', 'enable', 'disable', 'uninstall'] as const)(
    'shows preparation progress before %s credential checks finish',
    async (subcommand) => {
      state.listAccounts.mockImplementationOnce(async () => {
        expect(log.step).toHaveBeenCalledWith(`Preparing platform ${subcommand}`);
        expect(state.progress.start).toHaveBeenLastCalledWith('Checking Cloudflare access');
        throw new Error('credential check failed');
      });
      await expect(
        runInstalledPlatformCommand({
          givenOptions: {},
          subcommand,
          selector: state.manifest!.id,
          plan: true,
          runtime: '',
          fromRuntime: '',
          yes: false,
          purgeData: false,
          purgeResources: false,
        }),
      ).rejects.toMatchObject({
        cause: expect.objectContaining({ message: 'credential check failed' }),
      });
      expect(state.progress.clear).toHaveBeenCalledOnce();
      expect(acquirePlatformDatabaseLifecycleLock).not.toHaveBeenCalled();
      expect(installPlatform).not.toHaveBeenCalled();
      expect(note).not.toHaveBeenCalled();
    },
  );

  it('shows planning progress and clears it before printing a read-only plan', async () => {
    const plan = vi.mocked(createPlatformInstallPlan).getMockImplementation()!;
    vi.mocked(createPlatformInstallPlan).mockImplementationOnce(async (...args) => {
      expect(state.progress.start).toHaveBeenLastCalledWith('Preparing upgrade plan');
      return plan(...args);
    });
    await upgrade({ plan: true });
    expect(state.progress.clear.mock.invocationCallOrder.at(-1)).toBeLessThan(
      vi.mocked(note).mock.invocationCallOrder[0],
    );
    expect(installPlatform).not.toHaveBeenCalled();
    expect(state.progress.start).not.toHaveBeenCalledWith('Upgrading the platform');
  });

  it('shows progress while connecting to the authoritative database', async () => {
    vi.mocked(acquirePlatformDatabaseLifecycleLock).mockImplementationOnce(async () => {
      expect(state.progress.start).toHaveBeenLastCalledWith('Reading platform state');
      throw new Error('database unavailable');
    });
    await expect(upgrade()).rejects.toThrow('database unavailable');
    expect(state.progress.clear).toHaveBeenCalledTimes(2);
    expect(state.events).toEqual(['local-release']);
    expect(installPlatform).not.toHaveBeenCalled();
    expect(note).not.toHaveBeenCalled();
  });

  it('does not claim deployment started when credential preparation fails', async () => {
    state.createSecrets.mockImplementationOnce(() => {
      throw new Error('invalid credentials');
    });
    await expect(upgrade()).rejects.toThrow('invalid credentials');
    expect(installPlatform).not.toHaveBeenCalled();
    expect(state.progress.start).not.toHaveBeenCalledWith('Upgrading the platform');
    expect(state.progress.error).not.toHaveBeenCalled();
    expect(vi.mocked(note).mock.calls).not.toContainEqual([expect.anything(), 'Recovery']);
    expect(state.events).toEqual(['outer-release', 'local-release']);
  });

  it('keeps progress active through final database lock release', async () => {
    state.releaseDatabase.mockImplementationOnce(async () => {
      expect(state.progress.message).toHaveBeenLastCalledWith('Finalizing platform changes');
      expect(state.progress.stop).not.toHaveBeenCalled();
      expect(printSuccess).not.toHaveBeenCalled();
    });
    await upgrade();
    expect(state.progress.stop).toHaveBeenCalledExactlyOnceWith('Platform upgrade complete.');
  });

  it('reports a finalization failure without claiming success and still releases the local lock', async () => {
    state.releaseDatabase.mockRejectedValueOnce(new Error('database release failed'));
    await expect(upgrade()).rejects.toThrow('database release failed');
    expect(state.progress.error).toHaveBeenCalledExactlyOnceWith('Platform upgrade failed.');
    expect(state.progress.stop).not.toHaveBeenCalled();
    expect(printSuccess).not.toHaveBeenCalled();
    expect(state.events.at(-1)).toBe('local-release');
  });

  it.each(['waitingForDns', 'waitingForSandboxDrain'] as const)(
    'stops progress before explaining a %s pause',
    async (reason) => {
      vi.mocked(installPlatform).mockResolvedValueOnce({
        manifest: state.manifest!,
        waitingForDns: false,
        waitingForSandboxDrain: false,
        zoneNameServers: [],
        [reason]: true,
      });
      await upgrade();
      expect(state.progress.stop).toHaveBeenCalledExactlyOnceWith(
        'Platform operation paused; progress is saved.',
      );
      expect(state.progress.error).not.toHaveBeenCalled();
      expect(printSuccess).not.toHaveBeenCalled();
      expect(state.progress.stop.mock.invocationCallOrder[0]).toBeLessThan(
        vi.mocked(note).mock.invocationCallOrder.at(-1)!,
      );
      expect(state.events).toEqual(['outer-release', 'local-release']);
    },
  );

  it('forwards spinner cancellation to coordinated CLI shutdown', async () => {
    await upgrade();
    const onCancel = state.spinner.mock.calls[0][0].onCancel;
    const emit = vi.spyOn(process, 'emit').mockReturnValueOnce(true);
    // oxlint-disable-next-line typescript/no-unsafe-call -- Call the cancellation callback captured by the progress mock.
    onCancel();
    expect(emit).toHaveBeenCalledWith('SIGINT');
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => {
      throw new Error('test exit');
    });
    emit.mockReturnValueOnce(false);
    expect(onCancel).toThrow('test exit');
    expect(exit).toHaveBeenCalledWith(130);
  });

  it('reports a completed operation on a disabled installation without claiming enabled traffic', async () => {
    vi.mocked(installPlatform).mockResolvedValueOnce({
      manifest: { ...state.manifest!, desiredState: 'disabled', status: 'disabled' },
      waitingForDns: false,
      waitingForSandboxDrain: false,
      zoneNameServers: [],
    });
    await upgrade();
    expect(log.info).toHaveBeenCalledWith(
      'Application traffic remains paused. Enable the installation when you are ready.',
    );
    expect(log.info).not.toHaveBeenCalledWith(expect.stringContaining('Traffic is enabled'));
    expect(printSuccess).not.toHaveBeenCalledWith(expect.stringContaining('healthy'));
  });

  it('previews enabling a disabled installation without promising it will stay paused', async () => {
    state.manifest = { ...state.manifest!, desiredState: 'disabled', status: 'disabled' };
    await runInstalledPlatformCommand({
      givenOptions: {},
      subcommand: 'enable',
      selector: state.manifest.id,
      plan: true,
      runtime: '',
      yes: true,
    });
    expect(log.info).toHaveBeenCalledWith(
      'Application traffic may pause briefly during a safe cutover.',
    );
    expect(log.info).not.toHaveBeenCalledWith(
      expect.stringContaining('Application traffic will stay paused'),
    );
  });

  describe('repair while first administrator setup is pending', () => {
    const previousCode = 'a'.repeat(64);
    const previousSetup = JSON.stringify(
      parsePlatformAuthenticationSetup({
        connections: [
          {
            configuration: {
              id: 'company',
              kind: 'oidc',
              label: 'Company SSO',
              issuer: 'https://sso.example.com',
              clientId: 'old-client',
            },
            clientSecret: 'old-secret',
          },
        ],
        administratorConnectionId: 'company',
        admission: { mode: 'restricted' },
        protection: null,
        bootstrapCredentialHash: createHash('sha256').update(previousCode).digest('hex'),
      }),
    );
    const recovery = {
      databaseUrl: 'postgres://database',
      authenticationSetupJson: previousSetup,
      authSetupToken: 'b'.repeat(64),
      authBootstrapCode: previousCode,
    };
    let directory: string;
    let authFile: string;
    const repair = (overrides: { authConfig?: string; plan?: boolean; yes?: boolean } = {}) =>
      runInstalledPlatformCommand({
        givenOptions: {},
        subcommand: 'repair',
        selector: state.manifest!.id,
        plan: false,
        runtime: '',
        yes: true,
        ...overrides,
      });
    const replacement = () => state.createSecrets.mock.calls.at(-1)![0];

    beforeEach(async () => {
      directory = await mkdtemp(join(tmpdir(), 'void-repair-login-'));
      authFile = join(directory, 'auth.json');
      await writeFile(
        authFile,
        JSON.stringify({
          connections: [
            {
              configuration: {
                id: 'company',
                kind: 'oidc',
                label: 'Company SSO',
                issuer: 'https://sso.example.com',
                clientId: 'new-client',
              },
              clientSecretEnv: 'TEST_REPAIR_LOGIN_SECRET',
            },
          ],
        }),
      );
      vi.stubEnv('TEST_REPAIR_LOGIN_SECRET', 'new-secret');
      vi.spyOn(console, 'log').mockImplementation(() => {});
      vi.mocked(readInstallationRecoverySecrets).mockReturnValue(recovery);
      state.readAdministratorSetup.mockReset().mockResolvedValue({
        pending: true,
        usersExist: false,
        requestHash: authenticationSetupRequestHash(previousSetup),
      });
      state.manifest = {
        ...state.manifest!,
        deployment: createPlatformDeploymentManifest({
          ...state.manifest!.deployment,
          authentication: { providers: ['oidc'], configurable: true },
          capabilities: { ...state.manifest!.deployment.capabilities, githubOAuth: false },
        }),
      };
    });
    afterEach(async () => {
      await rm(directory, { recursive: true, force: true });
    });

    it('sends new login settings with a new setup code and keeps the setup authority', async () => {
      vi.mocked(installPlatform).mockResolvedValueOnce({
        manifest: state.manifest!,
        setupPending: true,
        waitingForDns: false,
        waitingForSandboxDrain: false,
        zoneNameServers: [],
      });
      await repair({ authConfig: authFile });
      const input = replacement();
      assert(typeof input.authenticationSetupJson === 'string');
      assert(typeof input.authBootstrapCode === 'string');
      const setup = parsePlatformAuthenticationSetup(JSON.parse(input.authenticationSetupJson));
      expect(setup.resetPending).toBe(true);
      expect(setup.connections[0]).toMatchObject({
        configuration: { clientId: 'new-client' },
        clientSecret: 'new-secret',
      });
      expect(input.authBootstrapCode).toMatch(/^[a-f0-9]{64}$/);
      expect(input.authBootstrapCode).not.toBe(previousCode);
      expect(setup.bootstrapCredentialHash).toBe(
        createHash('sha256').update(input.authBootstrapCode).digest('hex'),
      );
      expect(input).not.toHaveProperty('authSetupToken');
      expect(input.checkpoint).toBe(recovery);
      expect(log.info).toHaveBeenCalledWith(expect.stringContaining('/auth/callback'));
      expect(log.info).toHaveBeenCalledWith(
        `If sign-in fails, run \`void platform repair ${state.manifest!.id}\` to change the login settings.`,
      );
    });

    it.each([
      [
        'once the first administrator signed in',
        { pending: false, usersExist: true, requestHash: 'accepted' },
        'The first administrator has already signed in. Change login methods with `void platform config auth`.',
      ],
      [
        'when setup was never started',
        { pending: false, usersExist: false, requestHash: null },
        'Administrator setup was never started. Resume the install with `void platform install --resume --name',
      ],
    ])('refuses before any change %s', async (_label, setup, message) => {
      state.readAdministratorSetup.mockResolvedValueOnce(setup);
      await expect(repair({ authConfig: authFile })).rejects.toThrow(message);
      expect(state.createSecrets).not.toHaveBeenCalled();
      expect(installPlatform).not.toHaveBeenCalled();
    });

    it.each([
      [
        'a GitHub-only installation',
        () => {
          state.manifest = {
            ...state.manifest!,
            deployment: createPlatformDeploymentManifest({
              ...state.manifest!.deployment,
              authentication: { providers: ['github'] },
              capabilities: { ...state.manifest!.deployment.capabilities, githubOAuth: true },
            }),
          };
        },
        'Set VOID_PLATFORM_GITHUB_CLIENT_ID and VOID_PLATFORM_GITHUB_CLIENT_SECRET',
      ],
      [
        'a computer without the saved setup authority',
        () => {
          vi.mocked(readInstallationRecoverySecrets).mockReturnValue({
            databaseUrl: 'postgres://database',
          });
        },
        'needs the setup authority saved on the computer that installed the platform',
      ],
    ])('refuses %s before planning', async (_label, arrange, message) => {
      arrange();
      await expect(repair({ authConfig: authFile })).rejects.toThrow(message);
      expect(createPlatformInstallPlan).not.toHaveBeenCalled();
      expect(installPlatform).not.toHaveBeenCalled();
    });

    it('refuses on a disabled platform before planning', async () => {
      state.manifest = { ...state.manifest!, desiredState: 'disabled', status: 'disabled' };
      await expect(repair({ authConfig: authFile })).rejects.toThrow(
        `Run \`void platform enable ${state.manifest.id}\` first`,
      );
      expect(createPlatformInstallPlan).not.toHaveBeenCalled();
      expect(installPlatform).not.toHaveBeenCalled();
    });

    it('checks the file in a plan without reading the database', async () => {
      await repair({ authConfig: authFile, plan: true, yes: false });
      expect(log.info).toHaveBeenCalledWith(
        `Login settings will be replaced from ${authFile}; a new setup code is printed at the end.`,
      );
      expect(acquirePlatformDatabaseLifecycleLock).not.toHaveBeenCalled();
      expect(state.readAdministratorSetup).not.toHaveBeenCalled();
      await writeFile(
        authFile,
        JSON.stringify({ connections: [{ configuration: { kind: 'github', clientId: 'id' } }] }),
      );
      await expect(repair({ authConfig: authFile, plan: true, yes: false })).rejects.toThrow(
        'not which login methods',
      );
    });

    it('asks in a terminal only while setup is pending, and No keeps the saved settings', async () => {
      const tty = process.stdin.isTTY;
      Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
      try {
        vi.mocked(confirm).mockResolvedValueOnce(false);
        await repair({ yes: false });
        expect(confirm).toHaveBeenCalledExactlyOnceWith({
          message:
            'First administrator setup is not finished. Change the login settings before continuing?',
          initialValue: false,
        });
        expect(replacement()).not.toHaveProperty('authenticationSetupJson');

        vi.mocked(confirm).mockClear();
        state.progress.stop.mockClear();
        state.readAdministratorSetup.mockResolvedValueOnce({
          pending: false,
          usersExist: true,
          requestHash: 'accepted',
        });
        await repair({ yes: false });
        expect(confirm).not.toHaveBeenCalled();
      } finally {
        Object.defineProperty(process.stdin, 'isTTY', { value: tty, configurable: true });
      }
    });

    it('keeps the saved login settings when the first administrator signs in during repair', async () => {
      const pending = { ...recovery, authenticationSetupJson: 'new', authBootstrapCode: 'new' };
      vi.mocked(readPendingInstallationSecrets).mockReturnValueOnce(pending);
      state.readAdministratorSetup
        .mockResolvedValueOnce({
          pending: true,
          usersExist: false,
          requestHash: authenticationSetupRequestHash(previousSetup),
        })
        .mockResolvedValueOnce({
          pending: false,
          usersExist: true,
          requestHash: authenticationSetupRequestHash(previousSetup),
        });
      vi.mocked(installPlatform).mockRejectedValueOnce(
        new Error('platform: Authentication setup failed (HTTP 409).'),
      );
      await expect(repair({ authConfig: authFile })).rejects.toThrow(
        'The first administrator signed in before the new login settings were applied. Nothing changed.',
      );
      expect(writePendingInstallationSecrets).toHaveBeenCalledExactlyOnceWith(state.manifest, {
        ...pending,
        authenticationSetupJson: previousSetup,
        authBootstrapCode: previousCode,
      });
    });

    it('keeps the new login settings for a retry when the platform has not refused them', async () => {
      vi.mocked(installPlatform).mockRejectedValueOnce(new Error('Worker upload failed'));
      await expect(repair({ authConfig: authFile })).rejects.toThrow('Worker upload failed');
      expect(writePendingInstallationSecrets).not.toHaveBeenCalled();
    });
  });

  describe('enabling project custom domains', () => {
    const customHostnamePath = '/zones/zone/custom_hostnames?per_page=1';

    beforeEach(() => {
      state.manifest = {
        ...state.manifest!,
        deployment: createPlatformDeploymentManifest({
          ...state.manifest!.deployment,
          application: { baseDomain: 'example.com', zoneName: 'example.com', dedicatedZone: true },
        }),
      };
      const planner = vi.mocked(createPlatformInstallPlan).getMockImplementation()!;
      vi.mocked(createPlatformInstallPlan).mockImplementationOnce(async (...args) => {
        const plan = await planner(...args);
        return {
          ...plan,
          deployment: createPlatformDeploymentManifest({
            ...plan.deployment,
            capabilities: {
              ...plan.deployment.capabilities,
              ...(args[1].features?.customDomains ? { customDomains: true } : {}),
            },
          }),
          zone: { id: 'zone', name: 'example.com', nameServers: [], status: 'active' },
        };
      });
      state.createSecrets.mockReturnValue({ cloudflareApiToken: 'saved-runtime-token' });
      state.request.mockImplementation(async (path: string) => {
        state.events.push(`request:${path}`);
        return [];
      });
    });

    it('also checks Workers Routes on a platform without a dedicated zone', async () => {
      state.manifest = {
        ...state.manifest!,
        deployment: createPlatformDeploymentManifest({
          ...state.manifest!.deployment,
          application: { baseDomain: 'example.com', zoneName: 'example.com' },
        }),
      };
      await upgrade({ customDomains: true });
      const probe = state.events.findIndex((event) =>
        event.startsWith('request:/zones/zone/workers/routes/'),
      );
      expect(probe).toBeGreaterThan(-1);
      expect(probe).toBeLessThan(state.events.indexOf('installer-start'));
    });

    it('fails when the runtime creates no routes for custom domains', async () => {
      state.runtime = {
        ...state.runtime!,
        manifest: { ...state.runtime!.manifest, customDomainRoutes: undefined },
      };
      await upgrade({ customDomains: true });
      expect(installPlatform).toHaveBeenCalledOnce();

      state.manifest = {
        ...state.manifest!,
        deployment: createPlatformDeploymentManifest({
          ...state.manifest!.deployment,
          application: { baseDomain: 'example.com', zoneName: 'example.com' },
          capabilities: { ...state.manifest!.deployment.capabilities, customDomains: true },
        }),
      };
      await expect(upgrade()).rejects.toThrow('does not create Workers routes');
      expect(installPlatform).toHaveBeenCalledOnce();
    });

    it.each(['upgrade', 'repair'] as const)(
      'checks the retained token before %s can pause traffic',
      async (subcommand) => {
        await runInstalledPlatformCommand({
          givenOptions: {},
          subcommand,
          selector: state.manifest!.id,
          runtime: '',
          customDomains: true,
          plan: false,
          yes: true,
        });
        expect(state.clientTokens).toContain('saved-runtime-token');
        const probe = state.events.indexOf(`request:${customHostnamePath}`);
        expect(probe).toBeGreaterThan(-1);
        expect(probe).toBeLessThan(state.events.indexOf('installer-start'));
        expect(state.createSecrets).toHaveBeenCalledWith(
          expect.objectContaining({ cloudflareApiToken: '' }),
        );
      },
    );

    it.each([401, 403, 429, 503])(
      'stops before deployment when the token check returns %s',
      async (status) => {
        state.request.mockImplementation(async (path: string) => {
          if (path === customHostnamePath) {
            throw new PlatformCloudflareApiError(
              'upstream echoed saved-runtime-token',
              status,
              path,
            );
          }
          return [];
        });
        const failure = await upgrade({ customDomains: true }).catch((error: unknown) => error);
        expect(failure).toBeInstanceOf(Error);
        expect(String(failure)).toContain(`HTTP ${status}`);
        expect(String(failure)).not.toContain('saved-runtime-token');
        if (status === 403) {
          expect(String(failure)).toContain('SSL and Certificates → Edit');
        }
        if (status === 401 || status === 403) {
          expect(String(failure)).toContain(
            'Cloudflare denied the runtime token saved on this machine:',
          );
        }
        expect(installPlatform).not.toHaveBeenCalled();
        expect(state.events.filter((event) => event.startsWith('put:'))).toEqual([]);
      },
    );

    it('requires a runtime token when enabling custom domains without saved credentials', async () => {
      state.createSecrets.mockReturnValue({});
      await expect(upgrade({ customDomains: true })).rejects.toThrow(
        'VOID_PLATFORM_RUNTIME_CLOUDFLARE_API_TOKEN',
      );
      expect(installPlatform).not.toHaveBeenCalled();
    });

    it('checks an explicit replacement instead of the retained token', async () => {
      state.createSecrets.mockReturnValue({
        cloudflareApiToken: 'replacement-token',
        workerSecretUpdates: { CF_API_TOKEN: 'replacement-token' },
      });
      await upgrade({ customDomains: true });
      expect(state.clientTokens).toContain('replacement-token');
      expect(state.clientCredentials[state.clientTokens.indexOf('replacement-token')]).toEqual({
        role: 'runtime',
        source: 'environment',
      });
      expect(state.clientTokens).not.toContain('saved-runtime-token');
      expect(state.events).toContain(`request:${customHostnamePath}`);
    });

    it('does not check retained tokens when custom domains are already enabled', async () => {
      state.manifest = {
        ...state.manifest!,
        deployment: createPlatformDeploymentManifest({
          ...state.manifest!.deployment,
          capabilities: { ...state.manifest!.deployment.capabilities, customDomains: true },
        }),
      };
      await upgrade();
      expect(state.clientTokens).not.toContain('saved-runtime-token');
      expect(state.events).not.toContain(`request:${customHostnamePath}`);
    });

    it('can plan enabling custom domains without a runtime token', async () => {
      state.createSecrets.mockReturnValue({});
      await upgrade({ customDomains: true, plan: true });
      expect(state.clientTokens).not.toContain('saved-runtime-token');
      expect(installPlatform).not.toHaveBeenCalled();
      expect(state.events).not.toContain(`request:${customHostnamePath}`);
    });
  });

  describe('runtime token email access', () => {
    const emailPaths = [
      '/zones/mail-zone',
      '/zones/mail-zone/email/routing',
      '/zones/mail-zone/email/routing/rules?per_page=5',
      '/accounts/account/email/routing/addresses?per_page=5',
    ];
    const emailRequests = () =>
      state.events.filter(
        (event) => event.startsWith('request:') && /mail-zone|\/email\//.test(event),
      );
    const enableEmail = (desiredState: 'disabled' | 'enabled' = 'enabled') => {
      state.manifest = {
        ...state.manifest!,
        deployment: createPlatformDeploymentManifest({
          application: { baseDomain: 'apps.example.com', zoneName: 'example.com' },
          capabilities: { email: true },
          displayName: 'Example',
          emailSenderDomain: 'mail.example.com',
          emailSharedZoneId: 'mail-zone',
          installationSlug: 'example',
        }),
        ...(desiredState === 'disabled' ? { desiredState, status: 'disabled' as const } : {}),
      };
    };

    beforeEach(() => {
      state.createSecrets.mockReturnValue({ cloudflareApiToken: 'saved-runtime-token' });
      state.request.mockImplementation(async (path: string) => {
        state.events.push(`request:${path}`);
        return { name: 'assets' };
      });
    });

    it('checks the saved runtime token before the installer can pause traffic', async () => {
      await upgrade();
      expect(emailRequests()).toEqual([]);
      expect(state.clientTokens).not.toContain('saved-runtime-token');

      state.events.length = 0;
      state.progress.stop.mockClear();
      enableEmail();
      await upgrade();

      expect(state.clientTokens).toContain('saved-runtime-token');
      expect(emailRequests()).toEqual(emailPaths.map((path) => `request:${path}`));
      const installerStart = state.events.indexOf('installer-start');
      expect(installerStart).toBeGreaterThan(-1);
      for (const request of emailRequests()) {
        expect(state.events.indexOf(request)).toBeLessThan(installerStart);
      }
    });

    it('checks an explicit replacement token with the core runtime checks', async () => {
      enableEmail();
      state.createSecrets.mockReturnValue({
        cloudflareApiToken: 'replacement-token',
        workerSecretUpdates: { CF_API_TOKEN: 'replacement-token' },
      });

      await upgrade();

      expect(state.clientTokens).toContain('replacement-token');
      expect(state.clientTokens).not.toContain('saved-runtime-token');
      expect(emailRequests()).toEqual(emailPaths.map((path) => `request:${path}`));
    });

    it('stops before the installer and names the missing email permissions', async () => {
      enableEmail();
      state.request.mockImplementation(async (path: string) => {
        state.events.push(`request:${path}`);
        if (path.includes('/email/routing')) {
          throw new PlatformCloudflareApiError('Authentication error', 403, path);
        }
        return { name: 'assets' };
      });

      // The Workers can use a newer token than the one saved on this machine.
      await expect(upgrade()).rejects.toThrow(
        'platform: The runtime token saved on this machine cannot use platform email. Cloudflare denied: Zone → Zone Settings → Edit, Zone → Email Routing Rules → Edit, Account → Email Routing Addresses → Edit (HTTP 403). Void checked this token because VOID_PLATFORM_RUNTIME_CLOUDFLARE_API_TOKEN is not set. If the platform uses a different runtime token, set VOID_PLATFORM_RUNTIME_CLOUDFLARE_API_TOKEN to that token, and Void checks that token instead.',
      );
      expect(installPlatform).not.toHaveBeenCalled();

      // A token from VOID_PLATFORM_RUNTIME_CLOUDFLARE_API_TOKEN goes to the
      // Workers, so the message does not talk about the saved token.
      state.createSecrets.mockReturnValue({
        cloudflareApiToken: 'replacement-token',
        workerSecretUpdates: { CF_API_TOKEN: 'replacement-token' },
      });
      let explicit: Error | null = null;
      try {
        await upgrade();
      } catch (failure) {
        explicit = failure as Error;
      }
      expect(explicit?.message).toContain(
        'platform: The runtime token from VOID_PLATFORM_RUNTIME_CLOUDFLARE_API_TOKEN cannot use platform email. Cloudflare denied: Zone → Zone Settings → Edit, Zone → Email Routing Rules → Edit, Account → Email Routing Addresses → Edit (HTTP 403). Check that the token is valid',
      );
      expect(explicit?.message).not.toContain('saved on this machine');
      expect(installPlatform).not.toHaveBeenCalled();
      expect(state.events.filter((event) => event.startsWith('put:'))).toEqual([]);
    });

    it('continues with one warning only when the token saved on this machine is not valid', async () => {
      enableEmail();
      // Cloudflare's answers to a token that is not valid.
      state.request.mockImplementation(async (path: string) => {
        state.events.push(`request:${path}`);
        if (path === '/zones/mail-zone') {
          throw new PlatformCloudflareApiError('Invalid access token', 403, path);
        }
        if (path.includes('/email/routing')) {
          throw new PlatformCloudflareApiError('Authentication error', 401, path);
        }
        return { name: 'assets' };
      });

      await upgrade();

      expect(vi.mocked(log.warn).mock.calls).toEqual([
        [
          'The runtime API token saved on this machine is not valid (HTTP 401). Void cannot check the platform email permissions before it changes the platform, and it continues without this check. To do the check, set VOID_PLATFORM_RUNTIME_CLOUDFLARE_API_TOKEN to the runtime token of the platform.',
        ],
      ]);
      expect(emailRequests()).toEqual(emailPaths.map((path) => `request:${path}`));
      expect(installPlatform).toHaveBeenCalledOnce();

      vi.mocked(log.warn).mockClear();
      state.createSecrets.mockReturnValue({
        cloudflareApiToken: 'replacement-token',
        workerSecretUpdates: { CF_API_TOKEN: 'replacement-token' },
      });

      await expect(upgrade()).rejects.toThrow(
        'Cloudflare denied: Zone → Zone → Read, Zone → Zone Settings → Edit, Zone → Email Routing Rules → Edit, Account → Email Routing Addresses → Edit (HTTP 403)',
      );
      expect(log.warn).not.toHaveBeenCalled();
      expect(installPlatform).toHaveBeenCalledOnce();
    });

    it('checks a disabled installation only when the command enables it', async () => {
      enableEmail('disabled');
      await upgrade();
      expect(emailRequests()).toEqual([]);
      expect(installPlatform).toHaveBeenCalledOnce();

      state.progress.stop.mockClear();
      await runInstalledPlatformCommand({
        givenOptions: {},
        subcommand: 'enable',
        selector: state.manifest!.id,
        plan: false,
        runtime: '',
        yes: true,
      });

      expect(emailRequests()).toEqual(emailPaths.map((path) => `request:${path}`));
      expect(installPlatform).toHaveBeenCalledTimes(2);
    });
  });

  describe('uninstall with project Zero Trust', () => {
    const enabled = {
      active: true,
      destinations: ['*.apps.example.com'],
      applications: [{ role: 'shared project application', id: 'app', name: 'void-app' }],
      unfinishedDeletions: [],
    };
    const uninstall = (plan: boolean) =>
      runInstalledPlatformCommand({
        plan,
        purgeData: true,
        purgeResources: false,
        selector: state.manifest!.id,
        subcommand: 'uninstall',
        yes: true,
      });

    it('reads the state under the held lifecycle lock and refuses before disabling traffic', async () => {
      state.readProjectZeroTrust.mockResolvedValueOnce(enabled);
      await expect(uninstall(false)).rejects.toThrow(
        'Refusing to uninstall while project Zero Trust is enabled',
      );
      expect(state.readProjectZeroTrust).toHaveBeenCalledOnce();
      expect(state.readPlanZeroTrust).not.toHaveBeenCalled();
      expect(state.events).toEqual(['outer-release', 'local-release']);
    });

    it('reads the state for a plan without taking the lifecycle lock', async () => {
      state.readPlanZeroTrust.mockResolvedValueOnce(enabled);
      await expect(uninstall(true)).rejects.toThrow(
        'Refusing to uninstall while project Zero Trust is enabled',
      );
      expect(state.readPlanZeroTrust).toHaveBeenCalledExactlyOnceWith(
        'postgres://database',
        state.manifest!.id,
        state.manifest!.ownershipNonce,
      );
      expect(acquirePlatformDatabaseLifecycleLock).not.toHaveBeenCalled();
      expect(state.events).toEqual([]);
    });

    it('plans the uninstall when Zero Trust owns nothing', async () => {
      state.readPlanZeroTrust.mockResolvedValueOnce({
        active: false,
        destinations: [],
        applications: [],
      });
      await uninstall(true);
      expect(
        vi
          .mocked(note)
          .mock.calls.map(([message, title]) => [message, stripVTControlCharacters(title ?? '')]),
      ).toContainEqual([expect.any(String), 'Uninstall plan']);
      expect(state.events).toEqual([]);
    });
  });

  describe('platform Workers changed outside Void', () => {
    const apiWorker = () => state.manifest!.deployment.resources.apiWorker;
    const activeVersion = '44444444-4444-4444-8444-444444444444';
    const withApiWorker = () => {
      const original = vi.mocked(createPlatformInstallPlan).getMockImplementation()!;
      vi.mocked(createPlatformInstallPlan).mockImplementationOnce(async (...args) => {
        const plan = await original(...args);
        return {
          ...plan,
          actions: [
            ...plan.actions,
            {
              action: 'update',
              id: null,
              key: 'api-worker',
              kind: 'worker',
              name: apiWorker(),
              reason: 'installed',
            },
          ],
        };
      });
      // Void deployed the active version of the API Worker.
      state.request.mockImplementation(async (path: string) => {
        if (path.endsWith(`/${apiWorker()}/deployments`)) {
          return {
            deployments: [
              {
                id: 'deployment',
                created_on: '2026-09-14T00:00:03.000Z',
                versions: [{ version_id: activeVersion, percentage: 100 }],
              },
            ],
          };
        }
        if (path.endsWith(`/versions/${activeVersion}`)) {
          return {
            annotations: {
              'workers/message': encodeCloudflareVersionMessage([], {
                workers_dev: true,
                preview_urls: false,
                routes: [],
                crons: [],
                queueConsumers: [],
                workflows: [],
              }),
            },
          };
        }
        return { name: 'assets' };
      });
    };
    const gateWrites = () => state.events.filter((event) => event.startsWith('put:'));

    it('stops before any change when there is no terminal', async () => {
      withApiWorker();
      state.getWorkerLastDeployedFrom.mockResolvedValue('dash');

      let error: Error | null = null;
      try {
        await upgrade();
      } catch (failure) {
        error = failure as Error;
      }
      expect(error).toBeInstanceOf(Error);
      expect(error?.message).toContain(
        `These platform Workers need your approval before this command replaces their configuration:\n${apiWorker()}: changed in the Cloudflare dashboard\nNo platform Worker changed. This command did not pause application traffic.`,
      );
      expect(error?.message).toContain(
        `Run this command once in a terminal to review them:\n\`void platform upgrade ${state.manifest!.id}\``,
      );
      expect(error?.message).not.toContain('--yes');
      expect(state.getWorkerLastDeployedFrom).toHaveBeenCalledExactlyOnceWith(
        'account',
        apiWorker(),
      );
      expect(installPlatform).not.toHaveBeenCalled();
      expect(state.progress.start).not.toHaveBeenCalledWith('Upgrading the platform');
      expect(gateWrites()).toEqual([]);
      expect(state.cfRunner).not.toHaveBeenCalled();
    });

    it('runs unchanged when Void made the last change', async () => {
      withApiWorker();

      await upgrade();

      expect(state.getWorkerLastDeployedFrom).toHaveBeenCalledExactlyOnceWith(
        'account',
        apiWorker(),
      );
      expect(installPlatform).toHaveBeenCalledOnce();
      expect(vi.mocked(installPlatform).mock.calls[0][3]).not.toHaveProperty(
        'replaceOutsideChanges',
      );
      expect(state.cfRunner).not.toHaveBeenCalled();
    });

    it('warns in a plan and changes nothing', async () => {
      withApiWorker();
      state.getWorkerLastDeployedFrom.mockResolvedValue('api');

      await upgrade({ plan: true });

      expect(log.warn).toHaveBeenCalledWith(
        `These platform Workers need your approval before this command replaces their configuration:\n${apiWorker()}: changed in the Cloudflare API\nThis command replaces their configuration with the Void configuration. Run it in a terminal to review them first.`,
      );
      expect(installPlatform).not.toHaveBeenCalled();
      expect(state.events).toEqual([]);
    });

    describe('when Void cannot read the Worker', () => {
      const failure = (status: number) =>
        new PlatformCloudflareApiError('Cloudflare error', status);
      /** Answer the reads of one path with these answers, and the other reads as before. */
      const answer = (suffix: () => string, reply: () => Promise<unknown>) => {
        const original = state.request.getMockImplementation()!;
        state.request.mockImplementation(async (path: string) =>
          path.endsWith(suffix()) ? reply() : original(path),
        );
      };
      const reads = (suffix: string) =>
        state.request.mock.calls.filter(([path]) => String(path).endsWith(suffix)).length;

      it.each([
        {
          name: 'Cloudflare refuses the token',
          fail: () => state.getWorkerLastDeployedFrom.mockRejectedValue(failure(403)),
          attempts: () => state.getWorkerLastDeployedFrom.mock.calls.length,
          expected: { attempts: 1, message: '(HTTP 403)' },
        },
        {
          name: 'Cloudflare fails three times',
          fail: () => state.getWorkerLastDeployedFrom.mockRejectedValue(failure(500)),
          attempts: () => state.getWorkerLastDeployedFrom.mock.calls.length,
          expected: { attempts: 3, message: '(HTTP 500)' },
        },
        {
          name: 'the network fails three times',
          fail: () =>
            answer(
              () => `/${apiWorker()}/deployments`,
              async () => {
                throw new TypeError('fetch failed');
              },
            ),
          attempts: () => reads(`/${apiWorker()}/deployments`),
          expected: { attempts: 3, message: '(no HTTP response: fetch failed)' },
        },
        {
          name: 'the deployment data is malformed',
          fail: () =>
            answer(
              () => `/${apiWorker()}/deployments`,
              async () => ({ deployments: {} }),
            ),
          attempts: () => reads(`/${apiWorker()}/deployments`),
          expected: { attempts: 1, message: 'Cloudflare returned malformed deployment data' },
        },
        {
          name: 'the version read fails three times',
          fail: () =>
            answer(
              () => `/versions/${activeVersion}`,
              async () => {
                throw failure(503);
              },
            ),
          attempts: () => reads(`/versions/${activeVersion}`),
          expected: { attempts: 3, message: '(HTTP 503)' },
        },
      ])('stops before the installer when $name', async ({ fail, attempts, expected }) => {
        withApiWorker();
        fail();

        let error: Error | null = null;
        try {
          await upgrade();
        } catch (failure) {
          error = failure as Error;
        }

        expect(error?.message).toContain(apiWorker());
        expect(error?.message).toContain(expected.message);
        expect(error?.message).toContain(
          'No platform Worker changed. This command did not pause application traffic.',
        );
        expect(error?.message).toMatch(/run the command again\.$/i);
        expect(attempts()).toBe(expected.attempts);
        expect(installPlatform).not.toHaveBeenCalled();
        expect(state.progress.start).not.toHaveBeenCalledWith('Upgrading the platform');
        expect(gateWrites()).toEqual([]);
        expect(state.cfRunner).not.toHaveBeenCalled();
      });

      it('reads again after a rate limit and runs', async () => {
        withApiWorker();
        state.getWorkerLastDeployedFrom
          .mockRejectedValueOnce(failure(429))
          .mockResolvedValue('cf_cli');

        await upgrade();

        expect(state.getWorkerLastDeployedFrom).toHaveBeenCalledTimes(2);
        expect(installPlatform).toHaveBeenCalledOnce();
        expect(vi.mocked(installPlatform).mock.calls[0][3]).not.toHaveProperty(
          'replaceOutsideChanges',
        );
      });
    });

    describe('after a run stopped during a Worker cutover', () => {
      const voidVersion = '22222222-2222-4222-8222-222222222222';
      const earlierVersion = '33333333-3333-4333-8333-333333333333';
      const triggers = {
        workers_dev: true,
        preview_urls: false,
        routes: [],
        crons: [],
        queueConsumers: [],
        workflows: [],
      };
      // The run agreed to replace a change made outside Void on the API
      // Worker. It made Void's version active and stopped before the cutover
      // finished. The marker shows the Cloudflare CLI.
      const stoppedRun = (sessionsRequired: boolean) => {
        withApiWorker();
        state.manifest = recordWorkerCutoverStage(
          state.manifest!,
          1,
          'api',
          earlierVersion,
          voidVersion,
          apiWorker(),
          triggers,
          '2026-09-14T00:00:03.000Z',
        );
        state.request.mockImplementation(async (path: string) => {
          if (path.endsWith(`/${apiWorker()}/deployments`)) {
            return {
              deployments: [
                {
                  id: 'deployment',
                  created_on: '2026-09-14T00:00:03.000Z',
                  versions: [{ version_id: voidVersion, percentage: 100 }],
                },
              ],
            };
          }
          if (path.endsWith(`/versions/${voidVersion}`)) {
            return {
              annotations: { 'workers/message': encodeCloudflareVersionMessage([], triggers) },
            };
          }
          if (path.endsWith(`/versions/${earlierVersion}`)) {
            return { annotations: {} };
          }
          return { name: 'assets' };
        });
        // This installation has not changed to configurable sign-in yet.
        state.readAuthenticationState.mockResolvedValue({
          enabledProviders: [],
          protectedByAccess: false,
          sessionsRequired,
        });
      };

      it('stops before any change when the run restores an earlier version without a Void record', async () => {
        stoppedRun(false);

        let error: Error | null = null;
        try {
          await upgrade();
        } catch (failure) {
          error = failure as Error;
        }

        expect(error?.message).toContain(
          `${apiWorker()}: has an active version without a Void deployment record\nNo platform Worker changed.`,
        );
        expect(state.request).toHaveBeenCalledWith(
          `/accounts/account/workers/scripts/${apiWorker()}/versions/${earlierVersion}`,
        );
        expect(installPlatform).not.toHaveBeenCalled();
        expect(gateWrites()).toEqual([]);
      });

      it('runs when the installer keeps the version of Void, as the database shows', async () => {
        stoppedRun(true);

        await upgrade();

        expect(state.request).not.toHaveBeenCalledWith(
          `/accounts/account/workers/scripts/${apiWorker()}/versions/${earlierVersion}`,
        );
        expect(installPlatform).toHaveBeenCalledOnce();
        expect(vi.mocked(installPlatform).mock.calls[0][3]).not.toHaveProperty(
          'replaceOutsideChanges',
        );
      });
    });

    describe('in a terminal, after the operator agrees', () => {
      const createdCacheId = 'isr-cache-created-in-run';
      const runInTerminal = async () => {
        withApiWorker();
        const version = '11111111-1111-4111-8111-111111111111';
        const marker = JSON.stringify(
          createPlatformResourceOwnershipMarker({
            accountId: 'account',
            installationId: state.manifest!.id,
            ownershipNonce: state.manifest!.ownershipNonce,
            resourceId: apiWorker(),
            resourceKey: 'api-worker',
            resourceKind: 'worker',
            resourceName: apiWorker(),
          }),
        );
        state.request.mockImplementation(async (path: string) => {
          if (path.endsWith('/deployments')) {
            return {
              deployments: [
                {
                  id: 'deployment',
                  created_on: '2026-10-15T00:00:00.000Z',
                  versions: [{ version_id: version, percentage: 100 }],
                },
              ],
            };
          }
          if (path.endsWith(`/versions/${version}`)) {
            return {
              resources: {
                bindings: [{ name: 'PLATFORM_OWNERSHIP_MARKER', type: 'plain_text', text: marker }],
              },
            };
          }
          return { name: 'assets' };
        });
        // Like the installer: it creates a resource, uploads the Workers changed
        // outside Void with the configs that the run deploys, then pauses traffic.
        const installer = vi.mocked(installPlatform).getMockImplementation()!;
        vi.mocked(installPlatform).mockImplementation(
          async (plan, _secrets, existing, dependencies) => {
            dependencies.onFirstWrite?.();
            state.events.push('installer-start', 'create:isr-cache-kv');
            await dependencies.uploadOutsideChanges!([
              {
                account_id: 'account',
                compatibility_date: '2026-09-30',
                kv_namespaces: [{ binding: 'ISR_CACHE', id: createdCacheId }],
                main: join(state.runtime!.directory, state.runtime!.manifest.artifacts.api.path),
                name: apiWorker(),
                vars: { PLATFORM_OWNERSHIP_MARKER: marker },
              },
            ]);
            await dependencies.client.putKvValue(
              plan.account.id,
              'routing-kv-id',
              PLATFORM_DISABLED_KEY,
              'true',
            );
            return {
              manifest: existing!,
              waitingForDns: false,
              waitingForSandboxDrain: false,
              zoneNameServers: [],
            };
          },
        );
        state.progress.pause.mockImplementation(() => state.events.push('progress-pause'));
        state.progress.resume.mockImplementation(() => state.events.push('progress-resume'));
        vi.mocked(confirm).mockResolvedValueOnce(true);
        const tty = { stdin: process.stdin.isTTY, stdout: process.stdout.isTTY };
        Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
        Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
        try {
          await upgrade({ yes: false });
          return null;
        } catch (failure) {
          return failure as Error;
        } finally {
          vi.mocked(installPlatform).mockImplementation(installer);
          Object.defineProperty(process.stdin, 'isTTY', { value: tty.stdin, configurable: true });
          Object.defineProperty(process.stdout, 'isTTY', { value: tty.stdout, configurable: true });
        }
      };

      it('uploads with the run config when the installer asks, before traffic pauses', async () => {
        state.getWorkerLastDeployedFrom.mockResolvedValueOnce('api').mockResolvedValue('cf_cli');
        const uploaded: Array<string> = [];
        state.cfRunner.mockImplementation(async (operation: { configPath: string }) => {
          state.events.push('review-upload');
          uploaded.push(await readFile(operation.configPath, 'utf8'));
          return { status: 0, stdout: '', stderr: '' };
        });

        expect(await runInTerminal()).toBeNull();

        expect(confirm).toHaveBeenCalledWith({
          message: 'Replace the configuration of these Workers?',
          initialValue: false,
        });
        expect(state.cfRunner).toHaveBeenCalledOnce();
        expect(state.cfRunner.mock.calls[0][0]).toMatchObject({
          type: 'versions.upload',
          message: 'Void: replace changes made outside Void',
        });
        expect(state.events).toEqual([
          'installer-start',
          'create:isr-cache-kv',
          'progress-pause',
          'review-upload',
          'progress-resume',
          `put:${PLATFORM_DISABLED_KEY}`,
          'outer-release',
          'local-release',
        ]);
        expect(uploaded).toHaveLength(1);
        expect(uploaded[0]).toContain(createdCacheId);
        expect(JSON.stringify(state.manifest!.resources)).not.toContain(createdCacheId);
        expect(vi.mocked(installPlatform).mock.calls[0][3]).toMatchObject({
          replaceOutsideChanges: [apiWorker()],
        });
      });

      it('stops before traffic pauses and shows why when the Cloudflare CLI refuses', async () => {
        state.getWorkerLastDeployedFrom.mockResolvedValue('api');
        state.cfRunner.mockImplementation(async () => {
          state.events.push('review-upload');
          return { status: 1, stdout: '', stderr: '' };
        });

        const error = await runInTerminal();

        expect(error?.message).toBe(
          `platform: The Cloudflare CLI did not replace the changes to ${apiWorker()}. Its output above shows why. No deployment changed. This command did not pause application traffic.`,
        );
        expect(state.events).toContain('review-upload');
        expect(gateWrites()).toEqual([]);
        expect(state.progress.resume).toHaveBeenCalledOnce();
        expect(state.progress.error).toHaveBeenCalledWith('Platform upgrade failed.');
      });

      it('replaces an active version that Void did not deploy without a review upload', async () => {
        // An earlier run replaced the change with the Cloudflare CLI and then
        // stopped. The marker shows the Cloudflare CLI, but the active version
        // in runInTerminal still has no Void record of its triggers.
        expect(await runInTerminal()).toBeNull();

        expect(confirm).toHaveBeenCalledOnce();
        expect(state.cfRunner).not.toHaveBeenCalled();
        expect(state.events).toEqual([
          'installer-start',
          'create:isr-cache-kv',
          `put:${PLATFORM_DISABLED_KEY}`,
          'outer-release',
          'local-release',
        ]);
        expect(vi.mocked(installPlatform).mock.calls[0][3]).toMatchObject({
          replaceOutsideChanges: [apiWorker()],
        });
      });
    });
  });
  describe('R2 upload credentials', () => {
    const r2Pair = { R2_ACCESS_KEY_ID: 'new-id', R2_SECRET_ACCESS_KEY: 'new-secret' };
    const planWith = (...actions: Array<Omit<PlatformInstallPlanAction, 'id' | 'reason'>>) => {
      const original = vi.mocked(createPlatformInstallPlan).getMockImplementation()!;
      vi.mocked(createPlatformInstallPlan).mockImplementationOnce(async (...args) => {
        const plan = await original(...args);
        return {
          ...plan,
          actions: [
            ...plan.actions,
            ...actions.map((action) => ({ ...action, id: null, reason: 'test' })),
          ],
        };
      });
    };
    const assetsBucket = (
      action: 'create' | 'reuse' = 'reuse',
    ): Omit<PlatformInstallPlanAction, 'id' | 'reason'> => ({
      action,
      key: 'assets-bucket',
      kind: 'r2-bucket',
      name: 'void-example-assets',
    });
    const repair = (r2Fetch: typeof fetch) =>
      runInstalledPlatformCommand(
        {
          givenOptions: {},
          subcommand: 'repair',
          selector: state.manifest!.id,
          plan: false,
          runtime: '',
          yes: true,
        },
        { fetch: r2Fetch },
      );

    it('stops before any change when R2 rejects the pair from the environment', async () => {
      state.createSecrets.mockReturnValue({ workerSecretUpdates: r2Pair });
      planWith(assetsBucket());
      const r2Fetch = vi.fn(
        async () =>
          new Response(
            '<?xml version="1.0" encoding="UTF-8"?><Error><Code>SignatureDoesNotMatch</Code></Error>',
            { status: 403 },
          ),
      );

      await expect(repair(r2Fetch)).rejects.toThrow(
        'platform: R2 rejected the R2 key pair from the VOID_PLATFORM_R2_* environment variables (SignatureDoesNotMatch) on bucket void-example-assets. Void did not change the platform.',
      );

      expect(r2Fetch).toHaveBeenCalledOnce();
      expect(String((r2Fetch.mock.calls[0] as unknown as [string])[0])).toBe(
        'https://account.r2.cloudflarestorage.com/void-example-assets?list-type=2&max-keys=1',
      );
      expect(installPlatform).not.toHaveBeenCalled();
      expect(state.events.filter((event) => event.startsWith('put:'))).toEqual([]);
      expect(state.progress.start).not.toHaveBeenCalledWith('Repairing the platform');
      expect(vi.mocked(note).mock.calls).not.toContainEqual([expect.anything(), 'Recovery']);
      expect(writeInstallationManifest).not.toHaveBeenCalled();
      expect(state.manifest!.status).toBe('installed');
      expect(state.events).toEqual(['outer-release', 'local-release']);
    });

    it('sends an accepted pair from the environment to the Workers', async () => {
      state.createSecrets.mockReturnValue({ workerSecretUpdates: r2Pair });
      planWith(assetsBucket());
      const r2Fetch = vi.fn(async () => new Response('<ListBucketResult/>'));

      await repair(r2Fetch);

      expect(r2Fetch).toHaveBeenCalledOnce();
      expect(installPlatform).toHaveBeenCalledOnce();
      expect(vi.mocked(installPlatform).mock.calls[0][1]).toMatchObject({
        workerSecretUpdates: r2Pair,
      });
    });

    it('makes no R2 request when the Workers keep their pair', async () => {
      state.createSecrets.mockReturnValue({
        r2AccessKeyId: 'saved-id',
        r2SecretAccessKey: 'saved-secret',
        workerSecretUpdates: {},
      });
      planWith(assetsBucket());
      const r2Fetch = vi.fn();

      await repair(r2Fetch);

      expect(r2Fetch).not.toHaveBeenCalled();
      expect(installPlatform).toHaveBeenCalledOnce();
    });

    it('checks the pair saved on this machine when the run creates the api Worker', async () => {
      state.createSecrets.mockReturnValue({
        r2AccessKeyId: 'saved-id',
        r2SecretAccessKey: 'saved-secret',
        workerSecretUpdates: {},
      });
      planWith(assetsBucket(), {
        action: 'create',
        key: 'api-worker',
        kind: 'worker',
        name: 'void-example-api',
      });
      const r2Fetch = vi.fn(async () => new Response('denied', { status: 401 }));

      await expect(repair(r2Fetch)).rejects.toThrow(
        'R2 rejected the R2 key pair saved on this machine (HTTP 401) on bucket void-example-assets.',
      );
      expect(installPlatform).not.toHaveBeenCalled();
    });

    it('makes no R2 request when the run creates the assets bucket', async () => {
      state.createSecrets.mockReturnValue({ workerSecretUpdates: r2Pair });
      planWith(assetsBucket('create'));
      const r2Fetch = vi.fn();

      await repair(r2Fetch);

      expect(r2Fetch).not.toHaveBeenCalled();
      expect(installPlatform).toHaveBeenCalledOnce();
    });

    it('warns and continues when R2 cannot answer', async () => {
      state.createSecrets.mockReturnValue({ workerSecretUpdates: r2Pair });
      planWith(assetsBucket());
      const r2Fetch = vi.fn(async () => {
        throw new TypeError('fetch failed');
      });

      await repair(r2Fetch);

      expect(log.warn).toHaveBeenCalledWith(
        'Void could not check the R2 key pair from the VOID_PLATFORM_R2_* environment variables on bucket void-example-assets (fetch failed). It continues without this check.',
      );
      expect(installPlatform).toHaveBeenCalledOnce();
    });
  });
});
