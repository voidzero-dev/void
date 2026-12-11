import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { CloudflareOperation } from '@void/deploy-cloudflare';
import { log } from '@voidzero-dev/vite-plus-prompts';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import {
  createBundledCloudflareAuthRunner,
  ensureCloudflareAuthentication,
  runCloudflareAuthCommand,
} from '../../src/cli/cloudflare-auth.ts';
import { createDeployWranglerRunner } from '../../src/cli/deploy.ts';

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawn: vi.fn(),
  spawnSync: vi.fn(),
}));
vi.mock('../../src/cli/preset.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/cli/preset.ts')>()),
  resolveCloudflareOperationArgv: () => [process.execPath, 'bundled-cli.js'],
}));

/** A captured operation child that prints `stdout` and exits with `status`. */
function operationChild(status: number, stdout: string, stderr = '') {
  const child = Object.assign(new EventEmitter(), {
    pid: undefined,
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
  });
  setImmediate(() => {
    child.stdout.end(stdout);
    child.stderr.end(stderr);
    child.emit('close', status, null);
  });
  return child as unknown as ReturnType<typeof spawn>;
}

afterEach(() => {
  vi.resetAllMocks();
  vi.restoreAllMocks();
});

describe('cf browser login', () => {
  it.each([
    ['Cloudflare commands', () => createBundledCloudflareAuthRunner(process.cwd())],
    [
      'deploy',
      () => {
        const run = createDeployWranglerRunner(
          process.cwd(),
          'account-id',
          'https://api.cloudflare.com/client/v4',
        );
        return (operation: CloudflareOperation, capture: boolean) => run(operation, { capture });
      },
    ],
  ] as const)('%s shows the live login prompt', async (_, create) => {
    vi.spyOn(log, 'info').mockImplementation(() => {});
    const actions: Array<unknown> = [];
    vi.mocked(spawnSync).mockImplementation((_command, args, options) => {
      actions.push(JSON.parse(args![1]));
      // The login owns the terminal while it runs.
      expect(options?.stdio).toEqual(['inherit', 'inherit', 'inherit']);
      return { status: 0, stdout: '', stderr: '', signal: null, pid: 1, output: [] };
    });
    let reads = 0;
    vi.mocked(spawn).mockImplementation(((_command: string, args: Array<string>, options) => {
      actions.push(JSON.parse(args[1]));
      expect(options?.stdio).toEqual(['pipe', 'pipe', 'pipe']);
      return ++reads === 2
        ? operationChild(
            0,
            JSON.stringify({
              operationResult: 1,
              data: { loggedIn: true, accounts: [{ id: 'account-id' }] },
            }),
          )
        : operationChild(1, '');
    }) as typeof spawn);
    await expect(
      ensureCloudflareAuthentication({ runWrangler: create(), interactive: true }),
    ).resolves.toMatchObject({
      accounts: [{ id: 'account-id' }],
    });
    expect(actions).toEqual([
      { type: 'auth.whoami' },
      { type: 'auth.login' },
      { type: 'auth.whoami' },
    ]);
  });

  it('captures and decodes logout even when the caller requests human output', async () => {
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    vi.mocked(spawn).mockReturnValue(
      operationChild(
        0,
        JSON.stringify({
          operationResult: 1,
          data: { removed: true },
          output: 'Session removed.\n',
        }),
        'Provider note.\n',
      ),
    );
    const result = await createBundledCloudflareAuthRunner(process.cwd())(
      { type: 'auth.logout' },
      false,
    );
    expect(result).toMatchObject({ status: 0, data: { removed: true } });
    expect(vi.mocked(spawn).mock.calls[0]?.[2]?.stdio).toEqual(['pipe', 'pipe', 'pipe']);
    expect(stdout).toHaveBeenCalledWith('Session removed.\n');
    expect(stderr).toHaveBeenCalledWith('Provider note.\n');
  });

  it('runs asynchronous login with inherited terminal and supports cancellation', async () => {
    const child = new EventEmitter();
    vi.mocked(spawn).mockReturnValue(child as ReturnType<typeof spawn>);
    const controller = new AbortController();
    const result = runCloudflareAuthCommand(
      process.cwd(),
      { type: 'auth.login' },
      controller.signal,
    );
    expect(spawn).toHaveBeenCalledWith(
      process.execPath,
      ['bundled-cli.js', JSON.stringify({ type: 'auth.login' })],
      expect.objectContaining({
        stdio: 'inherit',
        signal: controller.signal,
      }),
    );
    child.emit('close', 0, null);
    await expect(result).resolves.toMatchObject({ status: 0, stdout: '', stderr: '' });
  });

  it('reports an asynchronous login spawn failure', async () => {
    const child = new EventEmitter();
    vi.mocked(spawn).mockReturnValue(child as ReturnType<typeof spawn>);
    const result = runCloudflareAuthCommand(process.cwd(), { type: 'auth.login' });
    child.emit('error', new Error('spawn failed'));
    child.emit('close', 0, null);
    await expect(result).resolves.toMatchObject({ status: null, error: 'spawn failed' });
  });
});
