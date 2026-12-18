import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { pathExists } from '../../../../test/path-exists.ts';
import { pc } from '../../src/cli/output.ts';
import { isProcessGroupRunning, runBehindSpinner, stopCommand } from '../../src/cli/subprocess.ts';

let root: string;
let beats: string;
const started: Array<ChildProcess> = [];

/** Block this thread, so that Node cannot collect a child that has exited. */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Start a command that starts a script, as an installer starts a lifecycle
 * script. Both add a line to the beats file every 10ms while they run. A
 * "stubborn" script goes on after SIGTERM.
 */
async function startCommand(script: 'polite' | 'stubborn'): Promise<ChildProcess> {
  const file = join(root, 'command.cjs');
  await writeFile(
    file,
    `const { spawn } = require('node:child_process');
const { appendFileSync } = require('node:fs');
const [beats, script, role = 'command'] = process.argv.slice(2);
if (role === 'command') {
  spawn(process.execPath, [__filename, beats, script, 'script'], { stdio: 'inherit' });
} else if (script === 'stubborn') {
  process.on('SIGTERM', () => {});
}
const beat = () => appendFileSync(beats, role + '\\n');
beat();
setInterval(beat, 10);
`,
  );
  const child = spawn(process.execPath, [file, beats, script], {
    detached: true,
    stdio: 'ignore',
  });
  started.push(child);
  return child;
}

async function commandAndScriptRun(): Promise<void> {
  await vi.waitFor(
    async () => {
      const lines = await readFile(beats, 'utf8');
      expect(lines).toContain('command');
      expect(lines).toContain('script');
    },
    { timeout: 10_000 },
  );
}

/** Whether a process still adds lines, 150ms after `stopCommand` returned. */
async function beatsGoOn(): Promise<boolean> {
  const atReturn = await readFile(beats, 'utf8');
  await new Promise((resolve) => {
    setTimeout(resolve, 150);
  });
  return (await readFile(beats, 'utf8')) !== atReturn;
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'void-init-subprocess-'));
  beats = join(root, 'beats');
});

afterEach(async () => {
  for (const child of started.splice(0)) {
    try {
      process.kill(-child.pid!, 'SIGKILL');
    } catch {
      // The test has stopped it.
    }
  }
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

it('finishes the spinner while a background process still has the output open', async () => {
  const release = join(root, 'release');
  const ready = join(root, 'ready');
  const done = join(root, 'done');
  await writeFile(
    join(root, 'background.cjs'),
    `
    const fs = require('node:fs');
    const timer = setInterval(() => {
      if (fs.existsSync('release')) {
        fs.writeFileSync('done', '');
        clearInterval(timer);
      }
    }, 20);
    setTimeout(() => clearInterval(timer), 15_000).unref();
    fs.writeFileSync('ready', '');
  `,
  );
  await writeFile(
    join(root, 'installer.cjs'),
    `
    const { spawn } = require('node:child_process');
    // On Windows the child must leave the installer's job object to survive its exit.
    spawn(process.execPath, ['background.cjs'], {
      stdio: ['ignore', 1, 2],
      detached: process.platform === 'win32',
      windowsHide: true,
    }).unref();
  `,
  );
  let finished = false;
  const result = runBehindSpinner('Installing', process.execPath, ['installer.cjs'], {
    cwd: root,
  }).then((result) => {
    finished = true;
    return result;
  });
  try {
    await vi.waitFor(async () => expect(await pathExists(ready)).toBe(true), { timeout: 5000 });
    await vi.waitFor(() => expect(finished).toBe(true), { timeout: 1000 });
    expect((await result).status).toBe(0);
  } finally {
    await writeFile(release, '');
    await result;
    if (await pathExists(ready)) {
      await vi.waitFor(async () => expect(await pathExists(done)).toBe(true), { timeout: 3000 });
    }
  }
});

describe('colors in the saved output', () => {
  const supported = pc.isColorSupported;
  afterEach(() => {
    pc.isColorSupported = supported;
  });

  /** What the command saw in FORCE_COLOR, given the CLI's color check and its environment. */
  async function forceColorSeen(colors: boolean, extra: NodeJS.ProcessEnv = {}): Promise<string> {
    pc.isColorSupported = colors;
    const env = { ...process.env, ...extra };
    for (const name of ['FORCE_COLOR', 'NO_COLOR'] as const) {
      if (!(name in extra)) {
        delete env[name];
      }
    }
    const outputPath = join(root, 'output.log');
    const result = await runBehindSpinner(
      'Building',
      process.execPath,
      ['-e', 'process.stdout.write(String(process.env.FORCE_COLOR))'],
      { cwd: root, env, outputPath },
    );
    expect(result.status).toBe(0);
    return await readFile(outputPath, 'utf8');
  }

  it('asks the command for colors when the terminal shows them', async () => {
    expect(await forceColorSeen(true)).toBe('1');
  });

  it('leaves colors off when the terminal does not show them', async () => {
    expect(await forceColorSeen(false)).toBe('undefined');
  });

  it('keeps an explicit FORCE_COLOR or NO_COLOR', async () => {
    expect(await forceColorSeen(true, { FORCE_COLOR: '0' })).toBe('0');
    await rm(join(root, 'output.log'));
    expect(await forceColorSeen(true, { NO_COLOR: '1' })).toBe('undefined');
  });
});

it.skipIf(process.platform === 'win32')('stops the command and rolls back on SIGHUP', async () => {
  const partial = join(root, 'partial');
  const ready = join(root, 'ready');
  const childCode = `
    const fs = require('node:fs');
    fs.writeFileSync(${JSON.stringify(partial)}, 'journal');
    fs.writeFileSync(${JSON.stringify(ready)}, String(process.pid));
    setInterval(() => {}, 1000);
  `;
  const runner = new URL('../../src/cli/subprocess.ts', import.meta.url).href;
  const init = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import { rmSync } from 'node:fs';
    import { runBehindSpinner } from ${JSON.stringify(runner)};
    await runBehindSpinner('Generating', process.execPath, ['-e', ${JSON.stringify(childCode)}], {
      cwd: process.cwd(),
      undo: () => rmSync(${JSON.stringify(partial)}, { force: true }),
    });
  `,
    ],
    { cwd: root, stdio: 'ignore' },
  );
  const ended = once(init, 'exit');
  let pgid: number | undefined;
  try {
    await vi.waitFor(
      async () => {
        pgid = Number(await readFile(ready, 'utf8'));
        expect(pgid).toBeGreaterThan(0);
      },
      { timeout: 4000 },
    );
    init.kill('SIGHUP');
    await ended;

    expect(isProcessGroupRunning(pgid!)).toBe(false);
    expect(await pathExists(partial)).toBe(false);
  } finally {
    init.kill('SIGTERM');
    if (pgid && isProcessGroupRunning(pgid)) {
      process.kill(-pgid, 'SIGKILL');
    }
    await ended;
  }
});

// Windows has no process groups: init stops a command there with `taskkill`.
describe.skipIf(process.platform === 'win32')('stopCommand (real processes)', () => {
  it('ends a command and what it started before it returns', async () => {
    const child = await startCommand('polite');
    await commandAndScriptRun();

    const startedAt = performance.now();
    stopCommand(child);
    const elapsed = performance.now() - startedAt;

    expect(await beatsGoOn()).toBe(false);
    // It returned when the processes ended, not when the time to end ran out.
    expect(elapsed).toBeLessThan(2000);
  });

  it('kills what goes on after SIGTERM when the time to end is over', async () => {
    const child = await startCommand('stubborn');
    await commandAndScriptRun();

    const startedAt = performance.now();
    stopCommand(child, 300);
    const elapsed = performance.now() - startedAt;

    expect(await beatsGoOn()).toBe(false);
    expect(elapsed).toBeGreaterThanOrEqual(300);
  });

  it('does nothing for a command that did not start', () => {
    expect(() => stopCommand(undefined)).not.toThrow();
  });
});

describe.skipIf(process.platform === 'win32')(
  'isProcessGroupRunning (real processes)',
  async () => {
    // Linux reads /proc and other systems read `ps`. Linux has both, so cover both there.
    const readers = [
      ...(process.platform === 'linux' ? [['/proc', 'linux']] : []),
      ...((await pathExists('/bin/ps')) ? [['ps', 'darwin']] : []),
    ] as Array<[string, NodeJS.Platform]>;

    it.each(readers)('finds a running process in %s', (_reader, platform) => {
      const child = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
      started.push(child);

      expect(isProcessGroupRunning(child.pid!, platform)).toBe(true);
    });

    it.each(readers)(
      'does not count in %s a process that has exited but that Node has not collected',
      async (_reader, platform) => {
        const done = join(root, 'done');
        const child = spawn('sh', ['-c', 'echo done > "$0"', done], {
          detached: true,
          stdio: 'ignore',
        });
        started.push(child);
        // Wait without the event loop, as an `exit` listener does. An awaited check here would
        // let Node collect the child, so this stays synchronous.
        for (let waited = 0; !existsSync(done) && waited < 5000; waited += 10) {
          sleepSync(10);
        }
        sleepSync(100);

        // Node has not seen the exit, and the process still answers a signal.
        expect(child.exitCode).toBeNull();
        expect(() => process.kill(child.pid!, 0)).not.toThrow();
        expect(isProcessGroupRunning(child.pid!, platform)).toBe(false);
      },
    );
  },
);
