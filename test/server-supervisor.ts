/**
 * Runs a test server and stops its whole process tree once the test process that started it is
 * gone. Start it through `spawnTestServer()` in `integration-helpers.ts`:
 *
 *   node test/server-supervisor.ts <command> [...args]
 *
 * A test process can die without running its teardown: the task runner and Vitest's watchdog
 * stop workers with SIGKILL. The server would then keep running, and a Vite+ process in its tree
 * would keep the task runner waiting for it. The test process holds the write end of this
 * process's stdin, so the end of stdin means that it is gone. The server runs in its own process
 * group (on Windows, as a process tree), which is stopped as a whole on the end of stdin, on
 * SIGTERM, SIGINT or SIGHUP, and when the server exits. This process exits once the group is
 * empty, with the server's exit code or signal.
 */
import type { ChildProcess } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { spawn as crossSpawn } from 'cross-spawn';
import { execFileAsync } from './child-process.ts';

/** Time the server's processes get to exit after SIGTERM before they are killed. */
const STOP_GRACE_MS = 3000;
const STOP_SIGNALS = ['SIGTERM', 'SIGINT', 'SIGHUP'] as const;
const isWindows = process.platform === 'win32';

const [command, ...args] = process.argv.slice(2);
if (!command) {
  console.error('Usage: node server-supervisor.ts <command> [...args]');
  process.exit(2);
}

const server: ChildProcess = crossSpawn(command, args, {
  stdio: ['ignore', 'inherit', 'inherit'],
  detached: !isWindows,
});

function serverExited(): boolean {
  return server.exitCode !== null || server.signalCode !== null;
}

/** Whether a process of the server's group is still running. */
function groupRunning(): boolean {
  if (isWindows || server.pid === undefined) {
    return !serverExited();
  }
  try {
    process.kill(-server.pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function signalGroup(signal: 'SIGTERM' | 'SIGKILL'): Promise<void> {
  if (server.pid === undefined) {
    return;
  }
  try {
    if (isWindows) {
      // Windows has no process groups or SIGTERM: end the tree while the server still roots it.
      if (!serverExited()) {
        await execFileAsync('taskkill', ['/pid', String(server.pid), '/T', '/F'], {
          stdio: 'ignore',
        });
      }
    } else {
      process.kill(-server.pid, signal);
    }
  } catch {
    // The group is already empty.
  }
}

async function groupStopped(timeoutMs: number): Promise<boolean> {
  for (const deadline = Date.now() + timeoutMs; Date.now() < deadline; await delay(25)) {
    if (!groupRunning()) {
      return true;
    }
  }
  return !groupRunning();
}

let stopping: Promise<void> | undefined;

/** Stops every process of the server's group, also the ones that ignore SIGTERM. */
function stopGroup(): Promise<void> {
  stopping ??= (async () => {
    await signalGroup('SIGTERM');
    if (!(await groupStopped(STOP_GRACE_MS))) {
      await signalGroup('SIGKILL');
      await groupStopped(STOP_GRACE_MS);
    }
  })();
  return stopping;
}

for (const signal of STOP_SIGNALS) {
  process.on(signal, () => void stopGroup());
}
process.stdin.on('data', () => {});
process.stdin.on('end', () => void stopGroup());
process.stdin.on('error', () => void stopGroup());

server.on('error', (error) => {
  console.error(`Could not start ${command}: ${error.message}`);
  process.exit(127);
});

server.on('exit', (code, signal) => {
  void stopGroup().then(() => {
    if (signal) {
      for (const stopSignal of STOP_SIGNALS) {
        process.removeAllListeners(stopSignal);
      }
      process.kill(process.pid, signal);
    }
    process.exit(code ?? 1);
  });
});
