import { spawn } from 'node:child_process';
import { closeSync, openSync, writeSync } from 'node:fs';
import { log as clackLog } from './interactive-prompts.ts';
import type { CliLogger } from './log-file.ts';
import { createSpinner, formatDuration, pc } from './output.ts';

/** How much of the end of the build output a failure prints in a terminal. */
export const BUILD_FAILURE_TAIL_LINES = 40;
/** CI runners discard the log file with the job, so a failure there prints more of it. */
export const BUILD_FAILURE_TAIL_LINES_CI = 200;
/** The most build output kept in memory for the failure tail. The file keeps all of it. */
const BUILD_OUTPUT_MEMORY_LIMIT = 256 * 1024;

export type DeployBuildOptions = {
  /** Shell command to run. */
  command: string;
  /** How the command is shown, for example `vp build`. */
  label: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  cliLog?: CliLogger;
  /** Show the build's own output as it runs instead of a progress line. `--debug` sets this. */
  showOutput?: boolean;
  /** Whether stdout is an interactive terminal. */
  isTerminal?: boolean;
};

/** A build that exited unsuccessfully. Its output was already printed. */
export class DeployBuildError extends Error {
  /** Exit code to leave with, read by `getExitCode`. */
  readonly status: number;

  constructor(label: string, status: number, signal: NodeJS.Signals | null) {
    super(
      signal
        ? `deploy: ${label} was stopped by ${signal}.`
        : `deploy: ${label} failed with exit code ${status}.`,
    );
    this.name = 'DeployBuildError';
    this.status = status;
  }
}

/** Where the full output of this deploy's build is saved: next to its JSONL log. */
export function buildOutputPath(cliLog: CliLogger | undefined): string | null {
  return cliLog?.path ? cliLog.path.replace(/\.jsonl$/, '.build.log') : null;
}

/** The last `count` lines of `output`, without trailing blank lines. */
export function tailLines(output: string, count: number): Array<string> {
  const lines = output.replaceAll('\r\n', '\n').split('\n');
  while (lines.length > 0 && lines.at(-1)?.trim() === '') {
    lines.pop();
  }
  return lines.slice(-count);
}

/** Children print color only when they see a terminal; keep it for the failure tail. */
function colorEnv(env: NodeJS.ProcessEnv, isTerminal: boolean): NodeJS.ProcessEnv {
  if (!isTerminal || env.NO_COLOR !== undefined || env.FORCE_COLOR !== undefined) {
    return env;
  }
  return { ...env, FORCE_COLOR: '1' };
}

/**
 * Run the app's build for `void deploy`. A terminal shows one progress line with the elapsed
 * time, then a single summary line. The full output goes to a file next to the deploy log. A
 * failed build prints the end of its output and where to find the rest, then throws
 * `DeployBuildError`.
 */
export async function runDeployBuild(options: DeployBuildOptions): Promise<void> {
  const { command, label, cwd, cliLog } = options;
  const isTerminal = options.isTerminal ?? process.stdout.isTTY === true;
  const startedAt = Date.now();
  cliLog?.info('build_start', { command: label });

  if (options.showOutput) {
    clackLog.step(`Building (${label})...`);
    const result = await runChild(command, cwd, options.env, 'inherit');
    finish(result, startedAt, options, null);
    clackLog.step(`Built in ${formatDuration(Date.now() - startedAt)}`);
    return;
  }

  const outputPath = buildOutputPath(cliLog);
  let fd: number | null = null;
  if (outputPath) {
    try {
      // Build output can show environment values, so only the owner may read it.
      fd = openSync(outputPath, 'wx', 0o600);
    } catch {
      fd = null;
    }
  }
  let recent = '';
  const onOutput = (chunk: Buffer) => {
    if (fd !== null) {
      try {
        writeSync(fd, chunk);
      } catch {
        // Losing the saved copy must not fail the build.
      }
    }
    recent += chunk.toString('utf8');
    if (recent.length > BUILD_OUTPUT_MEMORY_LIMIT) {
      recent = recent.slice(-BUILD_OUTPUT_MEMORY_LIMIT);
    }
  };

  const spinner = createSpinner({ indicator: 'timer' }, isTerminal);
  spinner.start(`Building (${label})`);
  let result: ChildResult;
  try {
    result = await runChild(command, cwd, colorEnv(options.env, isTerminal), onOutput);
  } finally {
    if (fd !== null) {
      closeSync(fd);
    }
  }

  if (result.code === 0) {
    spinner.clear();
    clackLog.step(`Built in ${formatDuration(Date.now() - startedAt)}`);
    finish(result, startedAt, options, outputPath);
    return;
  }

  spinner.error(
    result.signal
      ? `Build stopped by ${result.signal} (${label})`
      : `Build failed with exit code ${result.code} (${label})`,
  );
  const tail = tailLines(
    recent,
    isTerminal ? BUILD_FAILURE_TAIL_LINES : BUILD_FAILURE_TAIL_LINES_CI,
  );
  if (tail.length > 0) {
    process.stdout.write(`${tail.map((line) => `  ${line}`).join('\n')}\n`);
  }
  if (outputPath && fd !== null) {
    clackLog.message(`${pc.dim('Full build output:')} ${outputPath}`);
  }
  finish(result, startedAt, options, outputPath);
}

type ChildResult = { code: number; signal: NodeJS.Signals | null; error?: Error };

function runChild(
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  output: 'inherit' | ((chunk: Buffer) => void),
): Promise<ChildResult> {
  return new Promise((resolve) => {
    const child = spawn(command, {
      cwd,
      env,
      shell: true,
      stdio: output === 'inherit' ? 'inherit' : ['ignore', 'pipe', 'pipe'],
    });
    if (output !== 'inherit') {
      child.stdout?.on('data', output);
      child.stderr?.on('data', output);
    }
    child.once('error', (error) => resolve({ code: 1, signal: null, error }));
    child.once('close', (code, signal) => resolve({ code: code ?? 1, signal }));
  });
}

function finish(
  result: ChildResult,
  startedAt: number,
  options: DeployBuildOptions,
  outputPath: string | null,
): void {
  const durationMs = Date.now() - startedAt;
  if (result.code === 0 && !result.error) {
    options.cliLog?.info('build_end', { durationMs, ...(outputPath && { outputPath }) });
    return;
  }
  const error = new DeployBuildError(options.label, result.code, result.signal);
  options.cliLog?.error('build_failed', result.error ?? error, {
    durationMs,
    exitCode: result.code,
    ...(result.signal && { signal: result.signal }),
    ...(outputPath && { outputPath }),
  });
  if (result.error) {
    clackLog.error(`deploy: could not start ${options.label} — ${result.error.message}`);
  }
  throw error;
}
