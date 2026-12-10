import { execSync } from 'node:child_process';
import { readDeployHistory, recordDeployRun, usualDuration } from './deploy-timings.ts';
import { log as clackLog } from './interactive-prompts.ts';
import type { CliLogger } from './log-file.ts';
import { formatAge, formatDuration, pc, unwrappedOutput } from './output.ts';
import { runBehindSpinner } from './subprocess.ts';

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
  /** How long this project's build usually takes, from its recent deploys. */
  usualMs?: number;
  /**
   * A `buildHistoryKey` to read the usual build time from and save this one to. Managed deploys
   * time the whole run instead and pass `usualMs`.
   */
  history?: string;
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
export function buildOutputPath(cliLog: CliLogger | undefined): string | undefined {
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
  const usualMs =
    options.usualMs ??
    (options.history === undefined
      ? undefined
      : usualDuration(readDeployHistory(options.history), 'build'));
  const building = `Building (${label})${
    usualMs === undefined ? '' : ` · usually ${formatAge(usualMs)}`
  }`;
  const saveTime = (durationMs: number) => {
    if (options.history !== undefined) {
      recordDeployRun(options.history, { at: Date.now(), phases: { build: durationMs } });
    }
  };

  if (options.showOutput) {
    clackLog.step(`${building}...`);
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
    saveTime(durationMs);
    clackLog.step(`Built in ${formatDuration(durationMs)}`);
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
    saveTime(durationMs);
    clackLog.step(`Built in ${formatDuration(durationMs)}`);
    return;
  }
  cliLog?.error('build_failed', undefined, { durationMs, exitCode: status, outputPath });
  if (outputPath) {
    const saved = `${pc.dim('Build output saved to')} ${outputPath}`;
    clackLog.message(saved, { output: unwrappedOutput(saved) });
  }
  throw new DeployBuildError(label, status);
}
