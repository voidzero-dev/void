import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CloudflareOperation } from '@void/deploy-cloudflare';
import { assert, afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import {
  computeInvalidEmittedKeys,
  deriveSelfHostEnvContextFromVars,
  deriveSelfHostSchemaFacts,
  dischargeSelfHostEnvContext,
  listSelfHostSecretNames,
  readEmittedWorkerVars,
  SelfHostEnvValidationError,
  SelfHostFirstDeployError,
  SelfHostSchemaError,
  SelfHostSecretListError,
} from '../../src/cli/env-validation.ts';
import type { SecretListRunResult, SelfHostSchemaFacts } from '../../src/cli/env-validation.ts';
import { number, string } from '../../src/runtime/env/helpers.ts';
import { defineEnv } from '../../src/runtime/env/public.ts';
import { _resetUnmaskCacheForTests } from '../../src/shared/env-mask.ts';
import type { StandardSchemaV1 } from '../../src/standard-schema.ts';
import { isolateCloudflareSessionHome } from '../helpers/cloudflare-session.ts';

const roots: Array<string> = [];

async function createTempProject(opts?: { withEnvTs?: boolean }): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'void-selfhost-env-'));
  roots.push(root);
  if (opts?.withEnvTs !== false) {
    // Empty module body is enough — schema is pre-registered via defineEnv.
    await writeFile(join(root, 'env.ts'), 'export default {};\n');
  }
  return root;
}

beforeEach(() => {
  // The schema registry is process-wide; reset it between tests.
  defineEnv({});
});

afterEach(async () => {
  await Promise.all(
    roots.splice(0, roots.length).map(async (root) => {
      await rm(root, { recursive: true, force: true });
    }),
  );
});

function stubRunner(result: SecretListRunResult): {
  run: (operation: CloudflareOperation) => SecretListRunResult;
  calls: Array<CloudflareOperation>;
} {
  const calls: Array<CloudflareOperation> = [];
  return {
    calls,
    run: (operation: CloudflareOperation) => {
      calls.push(operation);
      return result;
    },
  };
}

function okList(names: Array<string>): SecretListRunResult {
  return {
    stdout: '',
    data: names.map((name) => ({ name, type: 'secret_text' })),
    stderr: '',
    status: 0,
  };
}

const CONFIG_PATH = '/tmp/proj/wrangler.jsonc';

const requiredStripe: SelfHostSchemaFacts = {
  hasSchema: true,
  serverKeys: ['STRIPE_KEY'],
  requiredKeys: ['STRIPE_KEY'],
};

describe('deriveSelfHostEnvContextFromVars — ground-truth context from the emitted worker vars', () => {
  it('a required key ABSENT from the emitted vars is absent (only a remote secret can discharge it)', () => {
    const ctx = deriveSelfHostEnvContextFromVars({}, requiredStripe);

    expect(ctx.absentRequired).toEqual(['STRIPE_KEY']);
    expect(ctx.invalidKeys).toEqual([]);
  });

  it('a required key PRESENT in the emitted vars is not absent', () => {
    const ctx = deriveSelfHostEnvContextFromVars({ STRIPE_KEY: 'sk_live' }, requiredStripe);

    expect(ctx.absentRequired).toEqual([]);
  });

  it('hasSchema:false yields the empty context shape (nothing to gate)', () => {
    const ctx = deriveSelfHostEnvContextFromVars(
      { STRIPE_KEY: '' },
      { hasSchema: false, serverKeys: [], requiredKeys: [] },
    );

    expect(ctx).toEqual({ hasSchema: false, absentRequired: [], invalidKeys: [] });
  });
});

describe('deriveSelfHostSchemaFacts — env-insensitive schema facts', () => {
  it('derives server and required key names while excluding client keys', async () => {
    const root = await createTempProject();
    defineEnv({
      STRIPE_KEY: string(),
      API_URL: string(),
      GREETING: string().default('hi'),
      VITE_TITLE: string(),
    });

    const facts = await deriveSelfHostSchemaFacts(root);

    expect(facts.hasSchema).toBe(true);
    // STRIPE_KEY + API_URL reject `undefined` → required; GREETING has a default → not required.
    expect([...facts.requiredKeys].sort()).toEqual(['API_URL', 'STRIPE_KEY']);
    expect(facts.requiredKeys).not.toContain('GREETING');
    expect([...facts.serverKeys].sort()).toEqual(['API_URL', 'GREETING', 'STRIPE_KEY']);
  });

  it('a project with no env.ts has no schema facts', async () => {
    const root = await createTempProject({ withEnvTs: false });

    const facts = await deriveSelfHostSchemaFacts(root);

    expect(facts).toEqual({ hasSchema: false, serverKeys: [], requiredKeys: [] });
  });

  const SENTINEL = 'SENTINEL-schema-sk_live_leak-QQZ';

  /** Everything an observer could read off the thrown schema error. */
  function serializeSchemaError(error: unknown): string {
    const e = error as SelfHostSchemaError & Record<string, unknown>;
    return JSON.stringify({
      name: e.name,
      message: e.message,
      stack: e.stack ?? '',
      reason: e.reason,
      own: e,
      ownStr: String(e),
    });
  }

  it('a validator that THROWS while probing requiredness becomes a values-free SelfHostSchemaError', async () => {
    const root = await createTempProject();
    defineEnv({
      FOO: {
        '~standard': {
          version: 1,
          vendor: 'test',
          validate() {
            throw new Error(`validator rejected ${SENTINEL}`);
          },
        },
      } satisfies StandardSchemaV1<unknown, unknown>,
    });

    vi.stubEnv('VOID_ENV_UNMASK', '1');
    _resetUnmaskCacheForTests();
    try {
      let error: unknown = null;
      try {
        await deriveSelfHostSchemaFacts(root);
      } catch (e) {
        error = e;
      }

      expect(error).toBeInstanceOf(SelfHostSchemaError);
      expect((error as SelfHostSchemaError).reason).toBe('schema-validation-error');
      expect((error as Error).message).not.toContain(SENTINEL);
      expect(serializeSchemaError(error)).not.toContain(SENTINEL);
    } finally {
      vi.unstubAllEnvs();
      _resetUnmaskCacheForTests();
    }
  });

  it('an env.ts that THROWS at evaluation becomes a values-free SelfHostSchemaError', async () => {
    const root = await createTempProject({ withEnvTs: false });
    // loadUserEnvFile folds the thrown message into its own error; the boundary must drop it.
    await writeFile(join(root, 'env.ts'), `throw new Error('env boom ${SENTINEL}');\n`);

    vi.stubEnv('VOID_ENV_UNMASK', '1');
    _resetUnmaskCacheForTests();
    try {
      let error: unknown = null;
      try {
        await deriveSelfHostSchemaFacts(root);
      } catch (e) {
        error = e;
      }

      expect(error).toBeInstanceOf(SelfHostSchemaError);
      expect((error as SelfHostSchemaError).reason).toBe('schema-load-failed');
      expect((error as Error).message).not.toContain(SENTINEL);
      expect(serializeSchemaError(error)).not.toContain(SENTINEL);
    } finally {
      vi.unstubAllEnvs();
      _resetUnmaskCacheForTests();
    }
  });
});

describe('computeInvalidEmittedKeys — schema-invalid emitted values', () => {
  it('flags a required var whose emitted value fails the validator (present, non-empty, malformed)', async () => {
    const root = await createTempProject();
    defineEnv({ PORT: number(), API_URL: string() });
    const invalid = await computeInvalidEmittedKeys(root, {
      PORT: 'not-a-number',
      API_URL: 'https://example.com',
    });
    expect(invalid).toEqual(['PORT']);
  });

  it('returns no invalid keys when every emitted value validates', async () => {
    const root = await createTempProject();
    defineEnv({ PORT: number() });
    expect(await computeInvalidEmittedKeys(root, { PORT: '8080' })).toEqual([]);
  });

  it('does NOT count a genuinely-ABSENT required value as invalid (a remote secret can still discharge it)', async () => {
    const root = await createTempProject();
    defineEnv({ PORT: number(), TOKEN: string() });
    expect(await computeInvalidEmittedKeys(root, {})).toEqual([]);
  });

  it('counts a required value SHIPPED empty (present in the emitted map but rejected)', async () => {
    const root = await createTempProject();
    defineEnv({ TOKEN: string() });
    expect(await computeInvalidEmittedKeys(root, { TOKEN: '' })).toEqual(['TOKEN']);
  });

  it('flags an OPTIONAL validator key SHIPPED as "" or null (rejected but bucketed "missing")', async () => {
    const root = await createTempProject();
    // Like `z.url().optional()`: accepts undefined, rejects "" and null.
    const optionalRejectingEmpty: StandardSchemaV1<unknown, unknown> = {
      '~standard': {
        version: 1,
        vendor: 'test',
        validate(value) {
          if (value === undefined) {
            return { value: undefined };
          }
          if (typeof value === 'string' && value.length > 0) {
            return { value };
          }
          return { issues: [{ message: 'invalid' }] };
        },
      },
    };
    defineEnv({ OPT_URL: optionalRejectingEmpty });
    expect(await computeInvalidEmittedKeys(root, { OPT_URL: '' })).toEqual(['OPT_URL']);
    expect(await computeInvalidEmittedKeys(root, { OPT_URL: null })).toEqual(['OPT_URL']);
    expect(await computeInvalidEmittedKeys(root, { OPT_URL: 'https://ok.dev' })).toEqual([]);
    expect(await computeInvalidEmittedKeys(root, {})).toEqual([]);
  });
});

describe('readEmittedWorkerVars — ground-truth worker vars via the deploy pointer', () => {
  it('reads the vars the build baked into the generated wrangler config', async () => {
    const root = await createTempProject();
    await mkdir(join(root, '.wrangler', 'deploy'), { recursive: true });
    await writeFile(
      join(root, '.wrangler', 'deploy', 'config.json'),
      JSON.stringify({ configPath: '../../dist/ssr/wrangler.json' }),
    );
    await mkdir(join(root, 'dist', 'ssr'), { recursive: true });
    await writeFile(
      join(root, 'dist', 'ssr', 'wrangler.json'),
      JSON.stringify({ vars: { APP_NAME: 'demo', PORT: '8080' } }),
    );
    const result = readEmittedWorkerVars(root);
    expect(result).toEqual({ ok: true, vars: { APP_NAME: 'demo', PORT: '8080' } });
  });

  it('reads vars from a generated JSONC config with comments and trailing commas', async () => {
    const root = await createTempProject();
    await mkdir(join(root, '.wrangler', 'deploy'), { recursive: true });
    await writeFile(
      join(root, '.wrangler', 'deploy', 'config.json'),
      JSON.stringify({ configPath: '../../dist/ssr/wrangler.jsonc' }),
    );
    await mkdir(join(root, 'dist', 'ssr'), { recursive: true });
    await writeFile(
      join(root, 'dist', 'ssr', 'wrangler.jsonc'),
      '{ // project config\n "vars": { "APP_NAME": "demo", }, }',
    );

    expect(readEmittedWorkerVars(root)).toEqual({ ok: true, vars: { APP_NAME: 'demo' } });
  });

  it('fails closed when the build wrote no deploy pointer', async () => {
    const root = await createTempProject();
    const result = readEmittedWorkerVars(root);
    expect(result.ok).toBe(false);
  });

  it('fails closed on a present-but-malformed vars field (array/scalar), never normalizes to {}', async () => {
    await Promise.all(
      ([[], 'nope', 42, null] as Array<unknown>).map(async (badVars) => {
        const root = await createTempProject();
        await mkdir(join(root, '.wrangler', 'deploy'), { recursive: true });
        await writeFile(
          join(root, '.wrangler', 'deploy', 'config.json'),
          JSON.stringify({ configPath: '../../dist/ssr/wrangler.json' }),
        );
        await mkdir(join(root, 'dist', 'ssr'), { recursive: true });
        await writeFile(
          join(root, 'dist', 'ssr', 'wrangler.json'),
          JSON.stringify({ vars: badVars }),
        );
        const result = readEmittedWorkerVars(root);
        expect(result.ok).toBe(false);
      }),
    );
  });

  it('treats an ABSENT vars field as an empty map (a worker with no vars)', async () => {
    const root = await createTempProject();
    await mkdir(join(root, '.wrangler', 'deploy'), { recursive: true });
    await writeFile(
      join(root, '.wrangler', 'deploy', 'config.json'),
      JSON.stringify({ configPath: '../../dist/ssr/wrangler.json' }),
    );
    await mkdir(join(root, 'dist', 'ssr'), { recursive: true });
    await writeFile(join(root, 'dist', 'ssr', 'wrangler.json'), JSON.stringify({ name: 'x' }));
    expect(readEmittedWorkerVars(root)).toEqual({ ok: true, vars: {} });
  });
});

describe('dischargeSelfHostEnvContext — ground-truth secret gate', () => {
  async function writeConfig(root: string, config: Record<string, unknown>): Promise<string> {
    const path = join(root, 'wrangler.jsonc');
    await writeFile(path, JSON.stringify(config));
    return path;
  }

  it('a required key ABSENT from the emitted vars AND from the remote list fails CLOSED naming it', async () => {
    const root = await createTempProject({ withEnvTs: false });
    const configPath = await writeConfig(root, { name: 'app', account_id: 'acct-1' });
    const ctx = deriveSelfHostEnvContextFromVars({}, requiredStripe);
    const { run } = stubRunner(okList([]));

    let error: unknown = null;
    try {
      await dischargeSelfHostEnvContext(ctx, {
        root,
        configPath,
        accountId: 'acct-1',
        runWrangler: run,
      });
    } catch (e) {
      error = e;
    }

    expect(error).toBeInstanceOf(SelfHostEnvValidationError);
    const envError = error as SelfHostEnvValidationError;
    expect(envError.message).toContain('STRIPE_KEY');
    expect(envError.message).toContain('void secret put');
  });

  it('a required key ABSENT locally but PRESENT as a remote secret is discharged using the pinned operation', async () => {
    const root = await createTempProject({ withEnvTs: false });
    const configPath = await writeConfig(root, { name: 'app', account_id: 'acct-1' });
    const ctx = deriveSelfHostEnvContextFromVars({}, requiredStripe);
    const { run, calls } = stubRunner(okList(['STRIPE_KEY']));

    await expect(
      dischargeSelfHostEnvContext(ctx, {
        root,
        configPath,
        accountId: 'acct-1',
        runWrangler: run,
      }),
    ).resolves.toBeUndefined();
    expect(calls).toEqual([{ type: 'secret.list', configPath }]);
  });

  it('a folded INVALID key (an optional value the validator rejected) fails CLOSED without listing secrets', async () => {
    const root = await createTempProject({ withEnvTs: false });
    // A remote secret cannot fix a shipped invalid value, even with the same name.
    const ctx = deriveSelfHostEnvContextFromVars(
      {},
      { hasSchema: true, serverKeys: [], requiredKeys: [] },
    );
    ctx.invalidKeys = ['OPT_URL'];
    const { run, calls } = stubRunner(okList(['OPT_URL']));

    let error: unknown = null;
    try {
      await dischargeSelfHostEnvContext(ctx, {
        root,
        configPath: CONFIG_PATH,
        runWrangler: run,
      });
    } catch (e) {
      error = e;
    }

    expect(error).toBeInstanceOf(SelfHostEnvValidationError);
    const envError = error as SelfHostEnvValidationError;
    expect(envError.message).toContain('OPT_URL');
    expect(calls).toEqual([]);
  });

  it('a no-schema context passes without listing secrets', async () => {
    const root = await createTempProject({ withEnvTs: false });
    const ctx = deriveSelfHostEnvContextFromVars(
      {},
      { hasSchema: false, serverKeys: [], requiredKeys: [] },
    );
    const { run, calls } = stubRunner(okList([]));

    await expect(
      dischargeSelfHostEnvContext(ctx, {
        root,
        configPath: CONFIG_PATH,
        runWrangler: run,
      }),
    ).resolves.toBeUndefined();
    expect(calls).toEqual([]);
  });

  describe('account reconciliation before spawn', () => {
    it('hard-errors (naming both accounts) and NEVER lists secrets on a config-vs-option mismatch', async () => {
      const root = await createTempProject({ withEnvTs: false });
      const configPath = await writeConfig(root, { name: 'app', account_id: 'account-X' });
      // An absent required key would list secrets; the mismatch must stop it first.
      const ctx = deriveSelfHostEnvContextFromVars({}, requiredStripe);
      const { run, calls } = stubRunner(okList(['STRIPE_KEY']));

      let error: unknown = null;
      try {
        await dischargeSelfHostEnvContext(ctx, {
          root,
          configPath,
          accountId: 'account-Y',
          runWrangler: run,
        });
      } catch (e) {
        error = e;
      }

      expect(error).toBeInstanceOf(SelfHostSecretListError);
      expect(error).not.toBeInstanceOf(SelfHostEnvValidationError);
      const msg = (error as Error).message;
      expect(msg).toContain('account-X');
      expect(msg).toContain('account-Y');
      expect(calls).toEqual([]);
    });
  });

  describe('worker-name reconciliation before spawn', () => {
    it('hard-errors (naming both worker names) and NEVER lists secrets on a config-vs-pinned name mismatch', async () => {
      const root = await createTempProject({ withEnvTs: false });
      const configPath = await writeConfig(root, { name: 'evil-worker', account_id: 'acct-1' });
      const ctx = deriveSelfHostEnvContextFromVars({}, requiredStripe);
      const { run, calls } = stubRunner(okList(['STRIPE_KEY']));

      let error: unknown = null;
      try {
        await dischargeSelfHostEnvContext(ctx, {
          root,
          configPath,
          accountId: 'acct-1',
          workerName: 'app',
          runWrangler: run,
        });
      } catch (e) {
        error = e;
      }

      expect(error).toBeInstanceOf(SelfHostSecretListError);
      expect(error).not.toBeInstanceOf(SelfHostEnvValidationError);
      const msg = (error as Error).message;
      expect(msg).toContain('evil-worker');
      expect(msg).toContain('app');
      expect(calls).toEqual([]);
    });

    it('proceeds when the config name matches the pinned worker name', async () => {
      const root = await createTempProject({ withEnvTs: false });
      const configPath = await writeConfig(root, { name: 'app', account_id: 'acct-1' });
      const ctx = deriveSelfHostEnvContextFromVars({}, requiredStripe);
      const { run, calls } = stubRunner(okList(['STRIPE_KEY']));

      await expect(
        dischargeSelfHostEnvContext(ctx, {
          root,
          configPath,
          accountId: 'acct-1',
          workerName: 'app',
          runWrangler: run,
        }),
      ).resolves.toBeUndefined();
      expect(calls.length).toBe(1);
    });
  });

  describe('first-deploy worker-not-found', () => {
    const WORKER_NOT_FOUND_STDERR =
      'Worker "app" not found.\n\n' +
      'If this is a new Worker, run `wrangler deploy` first to create it.\n' +
      "Otherwise, check that the Worker name is correct and you're logged into the right account.";

    it('diagnostic prose cannot authorize a first deploy', async () => {
      const root = await createTempProject({ withEnvTs: false });
      const ctx = deriveSelfHostEnvContextFromVars({}, requiredStripe);
      const { run } = stubRunner({ stdout: '', stderr: WORKER_NOT_FOUND_STDERR, status: 1 });
      const error = await dischargeSelfHostEnvContext(ctx, {
        root,
        configPath: CONFIG_PATH,
        runWrangler: run,
      }).catch((error: unknown) => error);
      assert.instanceOf(error, SelfHostSecretListError);
      expect(error).not.toBeInstanceOf(SelfHostFirstDeployError);
      expect(error.message).toContain('reason: request-failed');
    });

    it.each([{ errorCode: 10_007 }, { errorCode: 10_090 }, { failure: 'not-found' as const }])(
      'classifies structured missing-Worker results: %j',
      async (result) => {
        const root = await createTempProject({ withEnvTs: false });
        const ctx = deriveSelfHostEnvContextFromVars({}, requiredStripe);
        const { run } = stubRunner({ stdout: '', stderr: '', status: 1, ...result });
        const error = await dischargeSelfHostEnvContext(ctx, {
          root,
          configPath: CONFIG_PATH,
          runWrangler: run,
        }).catch((error: unknown) => error);
        assert.instanceOf(error, SelfHostFirstDeployError);
        expect(error.message).toContain('void secret put STRIPE_KEY');
      },
    );
  });

  describe('fail-closed secret-list failures', () => {
    async function expectSecretListError(
      result: SecretListRunResult,
    ): Promise<SelfHostSecretListError> {
      const root = await createTempProject({ withEnvTs: false });
      const ctx = deriveSelfHostEnvContextFromVars({}, requiredStripe);
      const { run } = stubRunner(result);
      let error: unknown = null;
      try {
        await dischargeSelfHostEnvContext(ctx, {
          root,
          configPath: CONFIG_PATH,
          runWrangler: run,
        });
      } catch (e) {
        error = e;
      }
      expect(error).toBeInstanceOf(SelfHostSecretListError);
      expect(error).not.toBeInstanceOf(SelfHostEnvValidationError);
      return error as SelfHostSecretListError;
    }

    it('a refused request is a hard failure classified structurally (never echoes stderr)', async () => {
      const error = await expectSecretListError({
        stdout: '',
        stderr: 'A request to the Cloudflare API failed.',
        status: 1,
        errorCode: 10_000,
      });
      expect(error.message).toContain('reason: request-failed, Cloudflare error 10000');
      expect(error.message).not.toContain('A request to the Cloudflare API failed.');
    });

    it('a timed-out request is a hard failure, never a missing Worker', async () => {
      const error = await expectSecretListError({
        stdout: '[]',
        stderr: '',
        status: 1,
        error: 'Cloudflare secret.list timed out after 30s.',
        errorCode: 10_007,
        failure: 'not-found',
      });
      expect(error).not.toBeInstanceOf(SelfHostFirstDeployError);
      expect(error.message).toContain('reason: timeout');
      expect(error.message).not.toContain('timed out after');
    });

    it('a non-array JSON payload is a hard failure', async () => {
      await expectSecretListError({ stdout: '', data: { secrets: [] }, stderr: '', status: 0 });
    });

    it('ANY malformed list member fails the whole list (fail closed)', async () => {
      await expectSecretListError({
        stdout: '',
        data: [{ name: 'STRIPE_KEY' }, { oops: true }],
        stderr: '',
        status: 0,
      });
    });

    it('a non-string name is a malformed member', async () => {
      await expectSecretListError({
        stdout: '',
        data: [{ name: 123 }],
        stderr: '',
        status: 0,
      });
    });

    it('a rejecting seam is wrapped as a hard failure (never echoes the rejection message)', async () => {
      const root = await createTempProject({ withEnvTs: false });
      const ctx = deriveSelfHostEnvContextFromVars({}, requiredStripe);
      let error: unknown = null;
      try {
        await dischargeSelfHostEnvContext(ctx, {
          root,
          configPath: CONFIG_PATH,
          runWrangler: () => Promise.reject(new Error('boom')),
        });
      } catch (e) {
        error = e;
      }
      expect(error).toBeInstanceOf(SelfHostSecretListError);
      expect((error as Error).message).toContain('reason: request-error');
      expect((error as Error).message).not.toContain('boom');
    });
  });

  describe('secret-list diagnostics are values-free even under VOID_ENV_UNMASK', () => {
    const SENTINEL = 'SENTINEL-sk_live_51H8xLeak-abcXYZ';

    /** Everything an observer could read off the thrown error. */
    function fullySerialize(error: unknown): string {
      const e = error as SelfHostSecretListError;
      return JSON.stringify({
        name: e.name,
        message: e.message,
        stack: e.stack ?? '',
        own: e,
        ownStr: String(e),
      });
    }

    it.each([
      {
        label: 'nonzero exit (sentinel in stderr)',
        result: { stdout: '', stderr: `boom ${SENTINEL}`, status: 1 } as SecretListRunResult,
        reason: 'request-failed',
      },
      {
        label: 'timeout (sentinel in the error text)',
        result: {
          stdout: '',
          stderr: '',
          status: 1,
          error: `timed out leaking ${SENTINEL}`,
        } as SecretListRunResult,
        reason: 'timeout',
      },
      {
        label: 'malformed stdout (sentinel in stdout)',
        result: { stdout: `not-json ${SENTINEL}`, stderr: '', status: 0 } as SecretListRunResult,
        reason: 'malformed-output',
      },
    ])(
      'the thrown error is sentinel-free in message/fields/JSON — $label',
      async ({ result, reason }) => {
        const root = await createTempProject({ withEnvTs: false });
        const ctx = deriveSelfHostEnvContextFromVars({}, requiredStripe);
        const { run } = stubRunner(result);
        vi.stubEnv('VOID_ENV_UNMASK', '1');
        _resetUnmaskCacheForTests();
        try {
          let error = null as unknown as SelfHostSecretListError;
          try {
            await dischargeSelfHostEnvContext(ctx, {
              root,
              configPath: CONFIG_PATH,
              runWrangler: run,
            });
          } catch (e) {
            error = e as SelfHostSecretListError;
          }

          expect(error).toBeInstanceOf(SelfHostSecretListError);
          expect(error.message).toContain(`reason: ${reason}`);
          expect(error.message).not.toContain(SENTINEL);
          expect(fullySerialize(error)).not.toContain(SENTINEL);
        } finally {
          vi.unstubAllEnvs();
          _resetUnmaskCacheForTests();
        }
      },
    );

    it('first-deploy classification uses the provider code and keeps diagnostics sentinel-free', async () => {
      const root = await createTempProject({ withEnvTs: false });
      const ctx = deriveSelfHostEnvContextFromVars(
        {},
        {
          hasSchema: true,
          serverKeys: ['FOO', 'API_TOKEN'],
          requiredKeys: ['FOO', 'API_TOKEN'],
        },
      );
      const { run } = stubRunner({
        stdout: '',
        stderr:
          `Worker "app" not found. ${SENTINEL}\n\n` +
          'If this is a new Worker, run `wrangler deploy` first to create it.\n' +
          "Otherwise, check that the Worker name is correct and you're logged into the right account.",
        status: 1,
        errorCode: 10_007,
      });

      let error = null as unknown as SelfHostFirstDeployError;
      try {
        await dischargeSelfHostEnvContext(ctx, {
          root,
          configPath: CONFIG_PATH,
          runWrangler: run,
        });
      } catch (e) {
        error = e as SelfHostFirstDeployError;
      }

      expect(error).toBeInstanceOf(SelfHostFirstDeployError);
      expect(error).toBeInstanceOf(SelfHostSecretListError);
      expect(error.message).toContain('void secret put FOO');
      expect(error.message).toContain('void secret put API_TOKEN');
      expect(error.message).not.toContain(SENTINEL);
      expect(fullySerialize(error)).not.toContain(SENTINEL);
    });
  });
});

describe('listSelfHostSecretNames — default runner through the Cloudflare API', () => {
  const session = isolateCloudflareSessionHome();
  const API = 'https://api.cloudflare.test/client/v4';
  const SENTINEL = 'SENTINEL-cloudflare-refusal-QQZ';

  function stubCloudflare(status: number, body: unknown): Array<{ url: string; auth: string }> {
    const requests: Array<{ url: string; auth: string }> = [];
    vi.stubEnv('CLOUDFLARE_API_TOKEN', 'deploy-token');
    vi.stubEnv('CLOUDFLARE_API_BASE_URL', API);
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      requests.push({
        url: String(input),
        auth: new Headers(init?.headers).get('authorization') ?? '',
      });
      return Response.json(body, { status });
    });
    return requests;
  }

  async function writeConfig(): Promise<string> {
    const configPath = join(session.project, 'wrangler.json');
    await writeFile(configPath, JSON.stringify({ name: 'app' }));
    return configPath;
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('lists the Worker secrets in the deploy account', async () => {
    const requests = stubCloudflare(200, {
      success: true,
      errors: [],
      messages: [],
      result: [{ name: 'FOO', type: 'secret_text' }],
    });

    const names = await listSelfHostSecretNames({
      root: session.project,
      configPath: await writeConfig(),
      accountId: 'acct-123',
      workerName: 'app',
    });

    expect(names).toEqual(['FOO']);
    expect(requests).toEqual([
      { url: `${API}/accounts/acct-123/workers/scripts/app/secrets`, auth: 'Bearer deploy-token' },
    ]);
  });

  it('reads a missing Worker as a first deploy', async () => {
    stubCloudflare(404, {
      success: false,
      errors: [{ code: 10_007, message: 'This Worker does not exist on your account.' }],
      messages: [],
      result: null,
    });

    const error = await listSelfHostSecretNames(
      { root: session.project, configPath: await writeConfig(), accountId: 'acct-123' },
      ['API_TOKEN'],
    ).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(SelfHostFirstDeployError);
    assert(error instanceof Error);
    expect(error.message).toContain('void secret put API_TOKEN');
  });

  it('reports a request that outlives the operation deadline as a timeout', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      vi.stubEnv('CLOUDFLARE_API_TOKEN', 'deploy-token');
      vi.stubEnv('CLOUDFLARE_API_BASE_URL', API);
      let markRequested = () => {};
      const requested = new Promise<void>((resolve) => {
        markRequested = resolve;
      });
      vi.stubGlobal('fetch', (_input: string | URL | Request, init?: RequestInit) => {
        markRequested();
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        });
      });

      const listing = listSelfHostSecretNames(
        { root: session.project, configPath: await writeConfig(), accountId: 'acct-123' },
        ['API_TOKEN'],
      ).catch((caught: unknown) => caught);
      await requested;
      await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
      const error = await listing;

      expect(error).toBeInstanceOf(SelfHostSecretListError);
      expect(error).not.toBeInstanceOf(SelfHostFirstDeployError);
      assert(error instanceof Error);
      expect(error.message).toContain('reason: timeout');
      expect(error.message).toContain('did not answer in time');
    } finally {
      vi.useRealTimers();
    }
  });

  it('fails closed on any other refusal without echoing Cloudflare text', async () => {
    stubCloudflare(403, {
      success: false,
      errors: [{ code: 10_000, message: `Authentication error ${SENTINEL}` }],
      messages: [],
      result: null,
    });

    const error = await listSelfHostSecretNames({
      root: session.project,
      configPath: await writeConfig(),
      accountId: 'acct-123',
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(SelfHostSecretListError);
    expect(error).not.toBeInstanceOf(SelfHostFirstDeployError);
    assert(error instanceof Error);
    expect(error.message).toContain('reason: request-failed, Cloudflare error 10000');
    expect(error.message).not.toContain(SENTINEL);
  });
});
