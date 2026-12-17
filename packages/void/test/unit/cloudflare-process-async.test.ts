import { mkdtempSync, writeFileSync } from 'node:fs';
import { rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CloudflareOperation } from '@void/deploy-cloudflare';
import type { SpinnerResult } from '@voidzero-dev/vite-plus-prompts';
import { afterAll, describe, expect, it, vi } from 'vite-plus/test';
import { spawnAsync } from '../../../../test/child-process.ts';
import { pathExists } from '../../../../test/path-exists.ts';
import { cloudflareOperationTimeoutMs } from '../../src/cli/cloudflare-operation-timeout.ts';
import { createCloudflareProcessRunner } from '../../src/cli/cloudflare-process.ts';
import { withDeployEstimate } from '../../src/cli/deploy-progress.ts';
import type { DeployProgress } from '../../src/cli/deploy-progress.ts';

const directory = mkdtempSync(join(tmpdir(), 'void-cf-process-'));
const child = join(directory, 'operation-child.mjs');
const marker = join(directory, 'still-running');

// Stands in for the bundled operation process, which runs cf. FAKE_MODE picks the behavior.
writeFileSync(
  child,
  `
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
const argument = process.argv[2];
const readOperation = () =>
  JSON.parse(
    argument.startsWith('--operation-file=')
      ? readFileSync(argument.slice('--operation-file='.length), 'utf8')
      : argument,
  );
const respond = (data) => process.stdout.write(JSON.stringify({ operationResult: 1, data }));
const mode = process.env.FAKE_MODE;
if (mode === 'hang') {
  // A cf process that would keep uploading after its parent was killed.
  spawn(process.execPath, ['-e', 'setTimeout(() => require("fs").writeFileSync(process.argv[1], ""), 1500)', process.env.FAKE_MARKER], { stdio: 'inherit' });
  setTimeout(() => {}, 60_000);
} else if (mode === 'delayed-write-reply') {
  writeFileSync(process.env.FAKE_MARKER, 'committed');
  setTimeout(() => respond({ success: true }), 60_000);
} else if (mode === 'echo') {
  const input = readFileSync(0, 'utf8');
  respond({ NO_COLOR: process.env.NO_COLOR ?? null, FORCE_COLOR: process.env.FORCE_COLOR ?? null, input });
} else if (mode === 'late-read') {
  setTimeout(() => respond(readOperation()), 300);
} else if (mode === 'large') {
  respond('x'.repeat(Number(process.env.FAKE_BYTES)));
} else {
  setTimeout(() => respond(readOperation()), Number(process.env.FAKE_DELAY_MS));
}
`,
);

vi.mock('../../src/cli/preset.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/cli/preset.ts')>()),
  resolveCloudflareOperationArgv: () => [process.execPath, child],
}));

afterAll(async () => {
  await rm(directory, { recursive: true, force: true });
});

const upload: CloudflareOperation = { type: 'versions.upload', workerName: 'app' };

function runner(env: NodeJS.ProcessEnv, timeoutMs?: number) {
  return createCloudflareProcessRunner({
    root: directory,
    env: { PATH: process.env.PATH, ...env },
    timeoutMs,
  });
}

describe('Cloudflare operation child', () => {
  it('stops an operation, and the cf processes it started, when it outlives its limit', async () => {
    let ticks = 0;
    const timer = setInterval(() => ticks++, 25);
    const startedAt = performance.now();
    try {
      const result = await runner({ FAKE_MODE: 'hang', FAKE_MARKER: marker }, 500)(upload, {
        capture: true,
      });
      expect(result.status).not.toBe(0);
      expect(result.error).toBe(
        'Void stopped waiting for Cloudflare operation versions.upload after 1 second. Check your network connection and https://www.cloudflarestatus.com. Before retrying a write, verify whether Cloudflare already applied it.',
      );
      expect(result.stderr).toContain('versions.upload after 1 second');
      expect(performance.now() - startedAt).toBeLessThan(5000);
      // The CLI's event loop ran while it waited.
      expect(ticks).toBeGreaterThan(5);
    } finally {
      clearInterval(timer);
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 2000);
    });
    expect(await pathExists(marker)).toBe(false);
  }, 20_000);

  it('asks the user to verify a write when its reply times out after commit', async () => {
    const committed = join(directory, 'committed');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const pending = runner({ FAKE_MODE: 'delayed-write-reply', FAKE_MARKER: committed })(
        {
          type: 'd1.execute',
          database: 'test',
          configPath: 'wrangler.json',
          sql: 'UPDATE counts SET n = n + 1',
        },
        { capture: true },
      );
      await vi.waitFor(async () => expect(await pathExists(committed)).toBe(true), {
        timeout: 5000,
      });
      vi.advanceTimersByTime(30 * 60_000);
      const result = await pending;
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('d1.execute after 30 minutes');
      expect(result.stderr).toContain(
        'Before retrying a write, verify whether Cloudflare already applied it.',
      );
    } finally {
      vi.runAllTimers();
      vi.useRealTimers();
    }
  }, 10_000);

  it('gives uploads and SQL imports longer than other operations', async () => {
    expect(cloudflareOperationTimeoutMs('versions.upload')).toBe(30 * 60 * 1000);
    expect(cloudflareOperationTimeoutMs('d1.import')).toBe(30 * 60 * 1000);
    expect(cloudflareOperationTimeoutMs('d1.migrations.apply')).toBe(30 * 60 * 1000);
    expect(cloudflareOperationTimeoutMs('d1.list')).toBe(10 * 60 * 1000);

    const setTimeout = vi.spyOn(globalThis, 'setTimeout');
    try {
      await runner({ FAKE_DELAY_MS: '0' })(upload, { capture: true });
      await runner({ FAKE_DELAY_MS: '0' })({ type: 'd1.list' }, { capture: true });
      const delays = setTimeout.mock.calls.map((call) => call[1]);
      expect(delays).toContain(30 * 60 * 1000);
      expect(delays).toContain(10 * 60 * 1000);
    } finally {
      setTimeout.mockRestore();
    }
  });

  it('keeps the deploy spinner updating while the operation runs', async () => {
    const messages: Array<string> = [];
    const spinner = {
      start() {},
      message(message?: string) {
        messages.push(message ?? '');
      },
      clear() {},
    } as unknown as SpinnerResult;
    const progress = {
      step: () => '',
      suffix: () => ' · 1s elapsed',
    } as unknown as DeployProgress;
    const s = withDeployEstimate(spinner, progress, true);
    s.start('Uploading the Worker and assets...');
    try {
      const result = await runner({ FAKE_DELAY_MS: '1300' })(upload, { capture: true });
      expect(result).toMatchObject({ status: 0, data: upload });
      // Read before the next tick: a blocked event loop redraws only after the child exits.
      expect(messages).toContain('Uploading the Worker and assets · 1s elapsed');
    } finally {
      s.clear();
    }
  });

  it.each([
    [{ NO_COLOR: '1' }, { NO_COLOR: '1', FORCE_COLOR: null }],
    [{ FORCE_COLOR: '3' }, { NO_COLOR: null, FORCE_COLOR: '3' }],
  ])('passes the color choice %j and stdin to the operation', async (color, expected) => {
    const result = await runner({ FAKE_MODE: 'echo', ...color })(
      { type: 'secret.put', workerName: 'app', name: 'TOKEN' },
      { capture: true, input: 'secret-value' },
    );
    expect(result).toMatchObject({ status: 0, data: { ...expected, input: 'secret-value' } });
  });

  it('keeps a large operation file until the child has read it', async () => {
    const operation = { ...upload, message: 'x'.repeat(10_000) };
    const result = await runner({ FAKE_MODE: 'late-read' })(operation, { capture: true });
    expect(result).toMatchObject({ status: 0, data: operation });
  });

  it('allows a full-size base64 Worker source without widening other reads', async () => {
    // Workers allow 64 MiB of source, which grows by a third when base64-encoded.
    const env = { FAKE_MODE: 'large', FAKE_BYTES: String(Math.ceil((64 * 1024 * 1024 * 4) / 3)) };
    const read = { type: 'versions.view', versionId: 'version-id', workerName: 'app' } as const;
    const source = await runner(env)({ ...read, includeSource: true }, { capture: true });
    expect(source.status).toBe(0);
    const other = await runner(env)(read, { capture: true });
    expect(other.status).not.toBe(0);
    expect(other.error).toBe(
      'Cloudflare operation versions.view returned more output than Void accepts.',
    );
  });
  it.skipIf(process.platform === 'win32')(
    'stops running operations when the CLI is interrupted',
    async () => {
      // Two operations run at once, so neither listener can mistake the other for the CLI's own handler.
      const script = join(directory, 'interrupted.mjs');
      await writeFile(
        script,
        `
import { spawn } from 'node:child_process';
const { stopWithCli } = await import(process.argv[2]);
for (const marker of process.argv.slice(3)) {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => require("fs").writeFileSync(process.argv[1], ""), 1500)', marker], { stdio: 'ignore', detached: true });
  stopWithCli(child);
}
setTimeout(() => process.kill(process.pid, 'SIGINT'), 200);
setTimeout(() => {}, 10_000);
`,
      );
      const markers = [join(directory, 'interrupted-1'), join(directory, 'interrupted-2')];
      const subprocess = fileURLToPath(new URL('../../src/cli/subprocess.ts', import.meta.url));
      const result = await spawnAsync(process.execPath, [script, subprocess, ...markers], {
        encoding: 'utf8',
        timeout: 10_000,
      });
      expect(result.stderr).toBe('');
      expect(result.status).toBe(130);
      await new Promise((resolve) => {
        setTimeout(resolve, 2000);
      });
      const markersExist = await Promise.all(markers.map((marker) => pathExists(marker)));
      expect(markers.filter((_, index) => markersExist[index])).toEqual([]);
    },
    20_000,
  );
});
