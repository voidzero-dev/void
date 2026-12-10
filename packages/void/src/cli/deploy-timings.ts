import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'pathslash';
import { writeFileAtomic } from '../shared/atomic-write.ts';
import { voidHomeDirectory } from './void-home.ts';

/** The parts of a deploy to a Void platform whose durations predict the next one, in order. */
export const PLATFORM_DEPLOY_PHASES = ['build', 'check', 'package', 'upload', 'platform'] as const;
/**
 * The same for a native Cloudflare deploy. "prepare" checks the build and its migrations;
 * "publish" uploads the Worker, applies migrations and waits for the new version to answer.
 */
export const CLOUDFLARE_DEPLOY_PHASES = ['build', 'prepare', 'publish'] as const;
export type DeployPhase =
  | (typeof PLATFORM_DEPLOY_PHASES)[number]
  | (typeof CLOUDFLARE_DEPLOY_PHASES)[number];

/** One successful deploy: how long each part took, and the upload's speed. */
export type DeployRun = {
  at: number;
  phases: Partial<Record<DeployPhase, number>>;
  uploadBytesPerSecond?: number;
};

type DeployTimingsFile = {
  version: 1;
  projects: Record<string, { updatedAt: number; runs: Array<DeployRun> }>;
};

/**
 * How many of a project's recent successful deploys its estimates come from; saving another
 * drops the oldest. Arbitrary: the median of five ignores up to two unusually slow or fast
 * deploys, and a lasting change, like a bigger build, moves it after three.
 */
export const ESTIMATE_RUNS = 5;
/**
 * How many projects keep runs for estimates; the least recently deployed are dropped first.
 * Arbitrary: it bounds the file, at about 750 bytes a project, to about 75 KB.
 */
export const ESTIMATE_PROJECTS = 100;

export function deployTimingsPath(): string {
  return join(voidHomeDirectory(), 'deploy-timings.json');
}

function readFile(): DeployTimingsFile {
  try {
    const parsed: unknown = JSON.parse(readFileSync(deployTimingsPath(), 'utf8'));
    if (
      parsed &&
      typeof parsed === 'object' &&
      'version' in parsed &&
      parsed.version === 1 &&
      'projects' in parsed &&
      parsed.projects &&
      typeof parsed.projects === 'object'
    ) {
      return parsed as DeployTimingsFile;
    }
  } catch {
    // Missing or unreadable history only means no estimate.
  }
  return { version: 1, projects: {} };
}

function isRun(value: unknown): value is DeployRun {
  return (
    !!value &&
    typeof value === 'object' &&
    'at' in value &&
    typeof value.at === 'number' &&
    'phases' in value &&
    !!value.phases &&
    typeof value.phases === 'object'
  );
}

/** The recent successful deploys of `project`, oldest first. */
export function readDeployHistory(project: string): Array<DeployRun> {
  const runs: unknown = readFile().projects[project]?.runs;
  return Array.isArray(runs) ? runs.filter(isRun) : [];
}

/** Add a successful deploy of `project` to the history. Never throws. */
export function recordDeployRun(project: string, run: DeployRun): void {
  try {
    const file = readFile();
    const runs = [...readDeployHistory(project), run].slice(-ESTIMATE_RUNS);
    file.projects[project] = { updatedAt: run.at, runs };
    const projects = Object.entries(file.projects)
      .sort(([, a], [, b]) => b.updatedAt - a.updatedAt)
      .slice(0, ESTIMATE_PROJECTS);
    file.projects = Object.fromEntries(projects);
    mkdirSync(voidHomeDirectory(), { recursive: true });
    writeFileAtomic(deployTimingsPath(), `${JSON.stringify(file)}\n`);
  } catch {
    // History only improves estimates; a deploy must not fail over it.
  }
}

function median(values: Array<number>): number | undefined {
  if (values.length === 0) {
    return undefined;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

/** How long `phase` usually takes, from the recent deploys that ran it. */
export function usualDuration(runs: Array<DeployRun>, phase: DeployPhase): number | undefined {
  // A hand-edited file can hold anything; only numbers count.
  return median(
    runs.flatMap(({ phases }) => (typeof phases[phase] === 'number' ? [phases[phase]] : [])),
  );
}

/** The usual upload speed in bytes per second. */
export function usualUploadSpeed(runs: Array<DeployRun>): number | undefined {
  return median(
    runs.flatMap((run) =>
      run.uploadBytesPerSecond !== undefined && run.uploadBytesPerSecond > 0
        ? [run.uploadBytesPerSecond]
        : [],
    ),
  );
}
