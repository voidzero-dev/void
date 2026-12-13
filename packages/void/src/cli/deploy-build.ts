import { execSync } from 'node:child_process';
import { getExitCode } from './deploy-helpers.ts';
import type { CliLogger } from './log-file.ts';
import {
  formatDuration,
  formatWait,
  getErrorMessage,
  log,
  pc,
  printDone,
  unwrappedOutput,
} from './output.ts';
import { runBehindSpinner } from './subprocess.ts';

export type DeployBuildOptions = {
  /** Shell command to run. */
  command: string;
  /** How the command is shown, for example `vp build`. */
  label: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** With `--debug`, the log is verbose and the build's own output shows as it runs. */
  cliLog?: CliLogger;
  /** How long this project's build usually takes, from its recent deploys. */
  usualMs?: number;
  /** Which step of the deploy the build is, e.g. `1/5`. */
  step?: string;
};

/** A build that exited unsuccessfully. Its output was already printed. */
export class DeployBuildError extends Error {
  /** Exit code to leave with, read by `getExitCode`. */
  readonly status: number;

  constructor(label: string, status: number | null) {
    super(
      status === null
        ? `deploy: ${label} was stopped by a signal.`
        : `deploy: ${label} failed with exit code ${status}.`,
    );
    this.name = 'DeployBuildError';
    this.status = status ?? 1;
  }
}

/** Where the full output of this deploy's build is saved: next to its JSONL log. */
function buildOutputPath(cliLog: CliLogger | undefined): string | undefined {
  return cliLog?.path ? cliLog.path.replace(/\.jsonl$/, '.build.log') : undefined;
}

/**
 * Run the app's build for `void deploy` behind a progress line with the elapsed time, then print
 * one summary line. The output is saved next to the deploy log. A failed build prints its output,
 * like the steps of `void init`, then throws `DeployBuildError`.
 */
export async function runDeployBuild(options: DeployBuildOptions): Promise<void> {
  const { command, label, cwd, env, cliLog } = options;
  cliLog?.info('build_start', { command: label });
  const building = `${options.step ? `${pc.dim(options.step)} ` : ''}Building (${label})${
    options.usualMs === undefined ? '' : ` · usually ${formatWait(options.usualMs)}`
  }`;

  if (cliLog?.verbose) {
    log.step(`${building}...`);
    const startedAt = performance.now();
    try {
      execSync(command, { cwd, env, stdio: 'inherit' });
    } catch (error) {
      const status = (error as { status?: unknown }).status;
      cliLog?.error('build_failed', error, { durationMs: performance.now() - startedAt });
      throw new DeployBuildError(label, typeof status === 'number' ? status : null);
    }
    const durationMs = performance.now() - startedAt;
    cliLog?.info('build_end', { durationMs });
    printDone(`Built in ${pc.dim(formatDuration(durationMs))}`);
    return;
  }

  const outputPath = buildOutputPath(cliLog);
  const { status, durationMs } = await runBehindSpinner(building, command, [], {
    cwd,
    env,
    shell: true,
    failed: `Build failed (${label})`,
    outputPath,
  });
  if (status === 0) {
    cliLog?.info('build_end', { durationMs, outputPath });
    printDone(`Built in ${pc.dim(formatDuration(durationMs))}`);
    return;
  }
  cliLog?.error('build_failed', undefined, { durationMs, exitCode: status, outputPath });
  if (outputPath) {
    const saved = `${pc.dim('Build output saved to')} ${outputPath}`;
    log.message(saved, { output: unwrappedOutput(saved) });
  }
  throw new DeployBuildError(label, status);
}

/**
 * Run `build`, or say why it failed and exit with its code. `runDeployBuild` has already shown
 * a failed build's output, so only another error, such as a command that cannot start, is printed.
 */
export async function buildOrExit(
  build: () => void | Promise<void>,
  exit: (code: number) => never,
): Promise<void> {
  try {
    await build();
  } catch (error) {
    if (!(error instanceof DeployBuildError)) {
      log.error(`deploy: build failed — ${getErrorMessage(error)}`);
    }
    exit(getExitCode(error));
  }
}
