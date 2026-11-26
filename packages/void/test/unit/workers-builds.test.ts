import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import {
  canPromptInTerminal,
  confirmWorkersBuildsWorker,
  readWorkersBuildsContext,
  resolveDeployOutputFile,
  withRecordedWorkersBuildsEnv,
  workersBuildsAccountMismatch,
  workersBuildsTargetMismatch,
  workersBuildsVersionSource,
  writeDeployOutputEntry,
} from '../../src/cli/workers-builds.ts';

const SHA = '0123456789abcdef0123456789abcdef01234567';

const BUILDS_ENV = {
  WORKERS_CI: '1',
  WORKERS_CI_BUILD_UUID: 'build-1',
  WORKERS_CI_BRANCH: 'main',
  WORKERS_CI_COMMIT_SHA: SHA,
  WRANGLER_CI_OVERRIDE_NAME: 'my-app',
  WRANGLER_CI_MATCH_TAG: 'tag-1',
  CLOUDFLARE_ACCOUNT_ID: 'account-1',
};

let dir: string | undefined;
afterEach(() => {
  vi.unstubAllEnvs();
  if (dir) {
    rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  }
});

function withTerminal<T>(interactive: boolean, run: () => T): T {
  const descriptors = [process.stdin, process.stdout].map((stream) => {
    const descriptor = Object.getOwnPropertyDescriptor(stream, 'isTTY');
    Object.defineProperty(stream, 'isTTY', { configurable: true, value: interactive });
    return { stream, descriptor };
  });
  try {
    return run();
  } finally {
    for (const { stream, descriptor } of descriptors) {
      if (descriptor) {
        Object.defineProperty(stream, 'isTTY', descriptor);
      } else {
        Reflect.deleteProperty(stream, 'isTTY');
      }
    }
  }
}

describe('Workers Builds detection', () => {
  it('reads the Builds context only when WORKERS_CI is set', () => {
    expect(readWorkersBuildsContext({})).toBeNull();
    expect(readWorkersBuildsContext({ WORKERS_CI: '0', WORKERS_CI_BRANCH: 'main' })).toBeNull();
    expect(readWorkersBuildsContext(BUILDS_ENV)).toEqual({
      buildId: 'build-1',
      branch: 'main',
      commit: SHA,
      workerName: 'my-app',
      matchTag: 'tag-1',
      accountId: 'account-1',
    });
  });

  it('reads the cf CLI Worker name and tag when the Wrangler ones are unset', () => {
    const { WRANGLER_CI_OVERRIDE_NAME: _name, WRANGLER_CI_MATCH_TAG: _tag, ...env } = BUILDS_ENV;
    expect(
      readWorkersBuildsContext({
        ...env,
        CLOUDFLARE_CI_OVERRIDE_WORKER_NAME: 'cf-app',
        CLOUDFLARE_CI_MATCH_WORKER_TAG: 'cf-tag',
      }),
    ).toMatchObject({ workerName: 'cf-app', matchTag: 'cf-tag' });
  });

  it('drops a commit value that is not a full SHA, as deploy-hook builds report the branch', () => {
    expect(
      readWorkersBuildsContext({ ...BUILDS_ENV, WORKERS_CI_COMMIT_SHA: 'main' })?.commit,
    ).toBeNull();
  });

  it('never prompts in Workers Builds, even on a terminal', () => {
    withTerminal(true, () => {
      expect(canPromptInTerminal({})).toBe(true);
      expect(canPromptInTerminal(BUILDS_ENV)).toBe(false);
    });
    withTerminal(false, () => {
      expect(canPromptInTerminal({})).toBe(false);
    });
  });

  it('records the Builds context and output file once, before project code can change them', () => {
    const recorded = withRecordedWorkersBuildsEnv(
      {},
      { ...BUILDS_ENV, WRANGLER_OUTPUT_FILE_PATH: '/tmp/builds/output.json' },
    );
    expect(recorded.workersBuilds?.workerName).toBe('my-app');
    expect(recorded.deployOutputFile).toMatch(/output\.json$/);
    expect(withRecordedWorkersBuildsEnv(recorded, {})).toEqual(recorded);
    expect(withRecordedWorkersBuildsEnv({}, {})).toEqual({
      workersBuilds: null,
      deployOutputFile: null,
    });
  });
});

describe('Workers Builds target checks', () => {
  const builds = readWorkersBuildsContext(BUILDS_ENV);

  it('accepts the Worker Builds is connected to', () => {
    expect(
      workersBuildsTargetMismatch(builds, { workerName: 'my-app', workerNameSource: 'config' }),
    ).toBeNull();
    expect(
      workersBuildsTargetMismatch(null, { workerName: 'other', workerNameSource: 'config' }),
    ).toBeNull();
  });

  it('names both Workers and the fix when the project deploys another Worker', () => {
    const message = workersBuildsTargetMismatch(builds, {
      workerName: 'other-app',
      workerNameSource: 'package',
    });
    expect(message).toContain('Workers Builds is connected to the Worker "my-app"');
    expect(message).toContain('this project deploys "other-app" (from the package.json name)');
    expect(message).toContain('Set cloudflare.name to "my-app" in void.config.ts');
    expect(message).toContain('Nothing was built or deployed.');
  });

  it('rejects a project account that differs from the Builds account', () => {
    expect(workersBuildsAccountMismatch(builds, undefined)).toBeNull();
    expect(workersBuildsAccountMismatch(builds, 'account-1')).toBeNull();
    expect(workersBuildsAccountMismatch(builds, 'account-2')).toContain(
      'Set cloudflare.account_id to "account-1" in void.config.ts',
    );
  });

  it('reports the commit and branch for the version message', () => {
    expect(workersBuildsVersionSource(builds)).toEqual({ commit: SHA, branch: 'main' });
    expect(workersBuildsVersionSource(null)).toBeUndefined();
    expect(workersBuildsVersionSource(readWorkersBuildsContext({ WORKERS_CI: '1' }))).toBe(
      undefined,
    );
  });
});

describe('Workers Builds Worker tag check', () => {
  const builds = readWorkersBuildsContext(BUILDS_ENV);

  function check(response: Response | Error, overrides: { token?: string } = {}) {
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      if (response instanceof Error) {
        throw response;
      }
      return response;
    });
    const result = confirmWorkersBuildsWorker({
      builds,
      workerName: 'my-app',
      accountId: 'account-1',
      apiBaseUrl: 'https://api.cloudflare.com/client/v4',
      token: 'token' in overrides ? overrides.token : 'builds-token',
      fetchImpl,
    });
    return { result, fetchImpl };
  }

  const service = (tag: unknown) =>
    Response.json({ success: true, result: { default_environment: { script: { tag } } } });

  it('returns the confirmed tag when the Worker matches the Builds tag', async () => {
    const { result, fetchImpl } = check(service('tag-1'));
    await expect(result).resolves.toEqual({ workerTag: 'tag-1' });
    expect(fetchImpl).toHaveBeenCalledWith(
      'https://api.cloudflare.com/client/v4/accounts/account-1/workers/services/my-app',
      expect.objectContaining({ headers: { Authorization: 'Bearer builds-token' } }),
    );
  });

  it('checks nothing outside Builds, without a match tag, or without a token', async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const base = {
      workerName: 'my-app',
      accountId: 'account-1',
      apiBaseUrl: 'https://api.cloudflare.com/client/v4',
      fetchImpl,
    };
    await expect(
      confirmWorkersBuildsWorker({ ...base, builds: null, token: 't' }),
    ).resolves.toEqual({ workerTag: null });
    await expect(
      confirmWorkersBuildsWorker({
        ...base,
        builds: readWorkersBuildsContext({ WORKERS_CI: '1' }),
        token: 't',
      }),
    ).resolves.toEqual({ workerTag: null });
    await expect(
      confirmWorkersBuildsWorker({ ...base, builds, token: undefined }),
    ).resolves.toEqual({ workerTag: null });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('explains a preview build when the Worker has another tag', async () => {
    const { result } = check(service('preview-tag'));
    const outcome = await result;
    expect(outcome).toHaveProperty('error');
    const message = (outcome as { error: string }).error;
    expect(message).toContain('This happens in preview builds');
    expect(message).toContain(
      'Clear Enable Preview Builds under Settings > Build > Branch control',
    );
    expect(message).toContain('Nothing was built or deployed.');
  });

  it('explains a missing Worker', async () => {
    const { result } = check(Response.json({ success: false }, { status: 404 }));
    await expect(result).resolves.toEqual({
      error: expect.stringContaining(
        'Reconnect this repository to a Worker under Settings > Build',
      ),
    });
  });

  it('fails closed with a retry when the Worker cannot be read', async () => {
    for (const response of [
      Response.json({ success: false }, { status: 403 }),
      service(undefined),
      new Response('not json'),
      new Error('network down'),
    ]) {
      const { result } = check(response);
      await expect(result).resolves.toEqual({
        error: expect.stringContaining('Retry the build. Nothing was built or deployed.'),
      });
    }
  });
});

describe('Wrangler-compatible deploy output', () => {
  it('resolves WRANGLER_OUTPUT_FILE_PATH before WRANGLER_OUTPUT_FILE_DIRECTORY', () => {
    expect(resolveDeployOutputFile({})).toBeNull();
    expect(
      resolveDeployOutputFile({
        WRANGLER_OUTPUT_FILE_PATH: '/tmp/a/output.json',
        WRANGLER_OUTPUT_FILE_DIRECTORY: '/tmp/b',
      }),
    ).toMatch(/\/tmp\/a\/output\.json$/);
    expect(resolveDeployOutputFile({ WRANGLER_OUTPUT_FILE_DIRECTORY: '/tmp/b' })).toMatch(
      /\/tmp\/b\/wrangler-output-\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}_\d{3}-[0-9a-f]{6}\.json$/,
    );
  });

  it('appends one ND-JSON deploy entry and keeps earlier entries', () => {
    dir = mkdtempSync(join(tmpdir(), 'void-builds-output-'));
    const file = join(dir, 'nested', 'output.json');
    writeDeployOutputEntry(
      file,
      { workerName: 'my-app', versionId: 'version-1', url: 'https://my-app.example.workers.dev' },
      () => {},
    );
    writeDeployOutputEntry(
      file,
      { workerName: 'my-app', versionId: 'version-2', url: undefined, workerTag: 'tag-1' },
      () => {},
    );
    const entries = readFileSync(file, 'utf8')
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(entries).toHaveLength(2);
    expect(entries[0]).toEqual({
      type: 'deploy',
      version: 1,
      worker_name: 'my-app',
      worker_tag: null,
      version_id: 'version-1',
      targets: ['https://my-app.example.workers.dev'],
      worker_name_overridden: false,
      timestamp: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
    });
    expect(entries[1]).toMatchObject({ version_id: 'version-2', worker_tag: 'tag-1', targets: [] });
  });

  it('warns instead of failing when the output file cannot be written', () => {
    dir = mkdtempSync(join(tmpdir(), 'void-builds-output-'));
    const blocker = join(dir, 'file');
    writeFileSync(blocker, '');
    const warnings: Array<string> = [];
    writeDeployOutputEntry(
      join(blocker, 'output.json'),
      { workerName: 'my-app', versionId: 'version-1', url: undefined },
      (message) => warnings.push(message),
    );
    expect(warnings).toEqual([
      expect.stringContaining('the deployment succeeded, but its result could not be written'),
    ]);
  });

  it('writes nothing without an output file', () => {
    const warn = vi.fn();
    writeDeployOutputEntry(null, { workerName: 'my-app', versionId: 'v', url: undefined }, warn);
    expect(warn).not.toHaveBeenCalled();
  });
});
