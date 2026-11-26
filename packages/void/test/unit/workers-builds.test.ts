import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import {
  canPromptInTerminal,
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
      accountId: 'account-1',
    });
  });

  it('reads the Worker name from the cf CLI override when the Wrangler one is unset', () => {
    const { WRANGLER_CI_OVERRIDE_NAME: _wrangler, ...env } = BUILDS_ENV;
    expect(
      readWorkersBuildsContext({ ...env, CLOUDFLARE_CI_OVERRIDE_WORKER_NAME: 'cf-app' })
        ?.workerName,
    ).toBe('cf-app');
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
      /\/tmp\/b\/wrangler-output-[\d-]+_[\d-]+_\d+-[0-9a-f]{6}\.json$/,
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
      { workerName: 'my-app', versionId: 'version-2', url: undefined },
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
    expect(entries[1]).toMatchObject({ version_id: 'version-2', targets: [] });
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
