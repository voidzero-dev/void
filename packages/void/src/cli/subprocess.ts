import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import {
  closeSync,
  createReadStream,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { constants, tmpdir } from 'node:os';
import { stripVTControlCharacters } from 'node:util';
import { join } from 'pathslash';
import { createSpinner, pc } from './output.ts';

type SubprocessResult = {
  /** The exit code, or null when a signal ended the command. */
  status: number | null;
  /** How long the command ran, in milliseconds. */
  durationMs: number;
};

// On POSIX, a terminal hangup does not reach the detached command group.
const STOP_SIGNALS: Array<NodeJS.Signals> =
  process.platform === 'win32' ? ['SIGINT', 'SIGTERM'] : ['SIGINT', 'SIGTERM', 'SIGHUP'];

/** How long a command the CLI stops has to end by itself before the CLI kills it. */
const STOP_GRACE_MS = 5000;
/** How long the CLI waits for the killed processes to go. */
const KILL_WAIT_MS = 1000;
/** How often the CLI checks whether a stopped command has ended. */
const STOP_POLL_MS = 25;

/** Wait without the event loop, which an `exit` listener cannot return to. */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Read the process states from /proc, which works without `ps` (slim container images have none). */
function isRunningInProc(pgid: number): boolean | undefined {
  let entries: Array<string>;
  try {
    entries = readdirSync('/proc');
  } catch {
    return undefined;
  }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) {
      continue;
    }
    let stat: string;
    try {
      stat = readFileSync(`/proc/${entry}/stat`, 'latin1');
    } catch {
      // The process has ended since the listing.
      continue;
    }
    // "pid (name) state ppid pgrp …". The name can contain spaces and parentheses.
    const [state, , group] = stat.slice(stat.lastIndexOf(')') + 2).split(' ', 3);
    if (Number(group) === pgid && state !== 'Z' && state !== 'X') {
      return true;
    }
  }
  return false;
}

function isRunningInPs(pgid: number): boolean | undefined {
  // By its path, so that it is found whatever the user's PATH is. One `-o`
  // for each column: POSIX reads the rest of an argument after "=" as the
  // column's header, so "pgid=,state=" would print the group alone.
  const listed = spawnSync('/bin/ps', ['-A', '-o', 'pgid=', '-o', 'state='], { encoding: 'utf8' });
  if (listed.status !== 0) {
    return undefined;
  }
  return listed.stdout.split('\n').some((row) => {
    const [group, state] = row.trim().split(/\s+/);
    return Number(group) === pgid && state !== undefined && !state.startsWith('Z');
  });
}

/**
 * Whether a process group still has a running member.
 *
 * A process that has exited stays in its group until its parent collects it,
 * and Node cannot collect the CLI's own child while an `exit` listener runs. For
 * such a group `kill(-pgid, 0)` keeps succeeding, so read the process states.
 */
export function isProcessGroupRunning(
  pgid: number,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const running = platform === 'linux' ? isRunningInProc(pgid) : isRunningInPs(pgid);
  if (running !== undefined) {
    return running;
  }
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
}

function signalGroup(pgid: number, signal: NodeJS.Signals): boolean {
  try {
    process.kill(-pgid, signal);
    return true;
  } catch {
    // The group has already ended.
    return false;
  }
}

function waitForGroupToEnd(pgid: number, timeoutMs: number): boolean {
  const deadline = performance.now() + timeoutMs;
  while (isProcessGroupRunning(pgid)) {
    if (performance.now() >= deadline) {
      return false;
    }
    sleepSync(STOP_POLL_MS);
  }
  return true;
}

/**
 * Stop a command that the CLI started, together with the processes it started,
 * and return when they have ended. The CLI exits next: a process that still ran
 * then would go on changing the project while the user retries.
 */
export function stopCommand(
  child: ChildProcess | undefined,
  graceMs: number = STOP_GRACE_MS,
): void {
  const pid = child?.pid;
  if (!pid) {
    return;
  }
  if (process.platform === 'win32') {
    // `child.kill()` would end only the shell that runs the command.
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    return;
  }
  // The command leads its own process group.
  if (!signalGroup(pid, 'SIGTERM') || waitForGroupToEnd(pid, graceMs)) {
    return;
  }
  // A process can ignore SIGTERM, but not SIGKILL.
  signalGroup(pid, 'SIGKILL');
  waitForGroupToEnd(pid, KILL_WAIT_MS);
}

async function replayOutput(path: string): Promise<void> {
  const { size } = statSync(path);
  if (size === 0) {
    return;
  }
  // Stop at the size on exit even if a background child is still writing.
  const output: AsyncIterable<string> = createReadStream(path, { encoding: 'utf8', end: size - 1 });
  let endsWithNewline = true;
  for await (const chunk of output) {
    endsWithNewline = chunk.endsWith('\n');
    if (!process.stdout.write(chunk)) {
      await once(process.stdout, 'drain');
    }
  }
  if (!endsWithNewline) {
    process.stdout.write('\n');
  }
}

const onSignal = (signal: NodeJS.Signals): void => {
  process.exit(128 + constants.signals[signal]);
};

/** Detached commands to stop with the CLI, sharing one set of listeners. */
const guardedCommands = new Set<ChildProcess>();

const stopGuardedCommands = (): void => {
  for (const child of guardedCommands) {
    stopCommand(child);
  }
};

const onGuardedSignal = (signal: NodeJS.Signals): void => {
  if (process.listenerCount(signal) === 1) {
    onSignal(signal);
    return;
  }
  // Another handler decides whether the CLI exits. The commands get the
  // interrupt that the terminal sent only to the CLI's group.
  for (const child of guardedCommands) {
    if (child.pid && process.platform !== 'win32') {
      signalGroup(child.pid, signal);
    }
  }
};

/**
 * Until the returned function is called, stop `child`, a detached command that
 * leads its own process group, when the CLI exits or is interrupted. Without
 * another handler for the interrupt, the CLI exits as it would have without one.
 */
export function stopWithCli(child: ChildProcess): () => void {
  if (guardedCommands.size === 0) {
    process.prependListener('exit', stopGuardedCommands);
    for (const signal of STOP_SIGNALS) {
      process.on(signal, onGuardedSignal);
    }
  }
  guardedCommands.add(child);
  return () => {
    if (!guardedCommands.delete(child) || guardedCommands.size > 0) {
      return;
    }
    process.removeListener('exit', stopGuardedCommands);
    for (const signal of STOP_SIGNALS) {
      process.removeListener(signal, onGuardedSignal);
    }
  };
}

/**
 * The command writes to a file, so it cannot tell that its output ends up in
 * a terminal and would print without colors. When the CLI's own check says the
 * terminal shows colors, pass that on with `FORCE_COLOR`, which Vite, Node,
 * npm and pnpm all respect. An explicit `FORCE_COLOR` or `NO_COLOR` wins.
 */
function colorEnvironment(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  if (!pc.isColorSupported || env.FORCE_COLOR !== undefined || env.NO_COLOR !== undefined) {
    return env;
  }
  return { ...env, FORCE_COLOR: '1' };
}

/** Run a command behind a spinner and print its output if it fails. */
export async function runBehindSpinner(
  message: string,
  command: string,
  args: Array<string>,
  options: {
    cwd: string;
    env?: NodeJS.ProcessEnv;
    shell?: boolean;
    /** The line to leave in place of the spinner when the command fails. */
    failed?: string;
    /** Removes partial changes after a failure or interruption. */
    undo?: () => void;
    /**
     * Keep the command's output in this new file instead of a temporary one. It must not exist.
     */
    outputPath?: string;
  },
  retryNpx?: (directory: string) => { args: Array<string>; env: NodeJS.ProcessEnv } | undefined,
): Promise<SubprocessResult> {
  const { failed, undo, outputPath, ...spawnOptions } = options;
  const directory = mkdtempSync(join(tmpdir(), 'void-command-'));
  const path = outputPath ?? join(directory, 'output.log');
  const cleanup = (): void => rmSync(directory, { recursive: true, force: true });
  let child: ChildProcess | undefined;
  const progress = createSpinner({ indicator: 'timer', cancelMessage: message });
  // A spinner reads Ctrl+C as a key press and exits the process. Mark the step
  // as stopped and finish rollback before the exit listener that reports the command's work.
  const onExit = (code: number): void => {
    if (child) {
      progress.cancel(message);
      stopCommand(child);
      undo?.();
      // The prompt library exits with 0. A caller such as create-void should
      // see a cancellation and stop, too.
      if (code === 0) {
        process.exitCode = 130;
      }
    }
    cleanup();
  };

  try {
    progress.start(message);
    process.prependListener('exit', onExit);
    for (const signal of STOP_SIGNALS) {
      process.on(signal, onSignal);
    }

    const startedAt = performance.now();
    let status: number | null = null;
    try {
      const run = (resolve: (status: number | null) => void, reject: (error: Error) => void) => {
        // Both writers share the same file offset. Inheriting a file instead
        // of a pipe lets the CLI finish even if a background child keeps it open.
        const fd = openSync(path, 'wx', 0o600);
        try {
          child = spawn(command, args, {
            ...spawnOptions,
            env: colorEnvironment(spawnOptions.env),
            stdio: ['ignore', fd, fd],
            detached: process.platform !== 'win32',
          });
          child.once('error', reject);
          child.once('exit', resolve);
        } finally {
          closeSync(fd);
        }
      };
      status = await new Promise<number | null>(run);
      const mismatch =
        /^(?:npm warn .*\r?\n)*npm error code EBADDEVENGINES\r?\n(?:npm error EBADDEVENGINES .*\r?\n)*npm error EBADDEVENGINES Invalid (?:devEngines\.packageManager|engine "packageManager")(?=\r?\n|$)/;
      const output = status === 1 && command === 'npx' ? readFileSync(path, 'utf8') : '';
      const retry = mismatch.test(stripVTControlCharacters(output)) && retryNpx?.(directory);
      if (retry) {
        ({ args, env: spawnOptions.env } = retry);
        rmSync(path);
        status = await new Promise<number | null>(run);
      }
    } finally {
      if (status !== 0 && !progress.isCancelled && undo) {
        // A failed generator can still have children writing its outputs.
        stopCommand(child);
        undo();
      }
      child = undefined;
      if (status === 0 || !failed) {
        progress.clear();
      } else if (!progress.isCancelled) {
        progress.error(failed);
      }
    }
    const durationMs = performance.now() - startedAt;
    if (status !== 0 && !progress.isCancelled) {
      await replayOutput(path);
    }
    return { status, durationMs };
  } finally {
    process.removeListener('exit', onExit);
    for (const signal of STOP_SIGNALS) {
      process.removeListener(signal, onSignal);
    }
    cleanup();
  }
}
