import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { describe, expect, it, vi } from 'vite-plus/test';
import { execFileAsync, spawnAsync } from '../../../../test/child-process.ts';

const node = process.execPath;

/** The parts of a `spawnSync` result that say how the command ended. */
function ending(result: {
  status: number | null;
  signal: NodeJS.Signals | null;
  error?: NodeJS.ErrnoException;
}) {
  return {
    status: result.status,
    signal: result.signal,
    code: result.error?.code,
  };
}

describe('spawnAsync', () => {
  it('times out while a grandchild still holds the output pipes', async () => {
    // The child starts a grandchild that inherits its stdout and outlives the timeout.
    const script = `
      const { spawn } = require('node:child_process');
      const grandchild = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], {
        stdio: 'inherit',
      });
      process.stdout.write(String(grandchild.pid));
      setInterval(() => {}, 1000);
    `;
    const started = performance.now();
    const result = await spawnAsync(node, ['-e', script], { timeout: 1000, encoding: 'utf8' });
    const elapsed = performance.now() - started;
    const grandchild = Number(result.stdout.trim());
    // A timeout before the PID is printed gives us 0, which signals the entire process group.
    expect(Number.isInteger(grandchild)).toBe(true);
    expect(grandchild).toBeGreaterThan(0);
    try {
      expect(ending(result)).toEqual({ status: null, signal: 'SIGTERM', code: 'ETIMEDOUT' });
      expect(elapsed).toBeLessThan(5000);
    } finally {
      try {
        process.kill(grandchild);
      } catch {
        // It has exited.
      }
    }
  }, 15_000);

  it('stops at maxBuffer like spawnSync', async () => {
    const args = ['-e', 'process.stdout.write("x".repeat(100)); setTimeout(() => {}, 3000)'];
    const sync = spawnSync(node, args, { maxBuffer: 10 });
    const result = await spawnAsync(node, args, { maxBuffer: 10 });
    expect(ending(result)).toEqual(ending(sync));
    expect(ending(result).code).toBe('ENOBUFS');
    expect(result.stdout).toEqual(sync.stdout);
  });

  it('stops at 1 MiB of output by default, like spawnSync', async () => {
    const result = await spawnAsync(node, ['-e', 'process.stdout.write("x".repeat(2e6))']);
    expect(ending(result).code).toBe('ENOBUFS');
  });

  it('resolves with the error like spawnSync when the command cannot start', async () => {
    const command = 'void-test-command-that-does-not-exist';
    const sync = spawnSync(command);
    const result = await spawnAsync(command);
    expect(ending(result)).toEqual(ending(sync));
    expect(ending(result).code).toBe('ENOENT');
    expect(result.output).toBe(sync.output);
  });

  it.runIf(process.platform === 'win32')(
    'resolves with EINVAL like spawnSync for a .cmd file without a shell',
    async () => {
      const root = await mkdtemp(join(tmpdir(), 'void-child-process-'));
      try {
        const file = join(root, 'hello.cmd');
        await writeFile(file, '@echo hello\r\n');
        const sync = spawnSync(file);
        const result = await spawnAsync(file);
        expect(ending(result)).toEqual(ending(sync));
        expect(ending(result).code).toBe('EINVAL');
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );
});

describe('execFileAsync', () => {
  it("passes the child's stderr on unless stdio is set, like execFileSync", async () => {
    const args = ['-e', 'process.stderr.write("from the child")'];
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const written = () => write.mock.calls.map(([chunk]) => String(chunk));
    try {
      await execFileAsync(node, args);
      expect(written()).toContain('from the child');

      write.mockClear();
      await execFileAsync(node, args, { stdio: 'pipe' });
      expect(written()).not.toContain('from the child');
    } finally {
      write.mockRestore();
    }
  });
});
