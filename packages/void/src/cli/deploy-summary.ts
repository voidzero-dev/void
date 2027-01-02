import { formatSandboxInstanceType } from '@void/deploy-core';
import type { SandboxInstanceType } from '@void/deploy-core';
import { formatAppCallEntryPoints } from '../router/app-call-entry-points.ts';
import type { AppCallEntryPoint } from '../router/app-call-entry-points.ts';
import type { ProjectSubdomains } from './client.ts';
import type { DeployTiming } from './deploy-progress.ts';
import {
  formatCountBold,
  formatDuration,
  log,
  note,
  pc,
  printSuccess,
  sanitizeTerminalText,
} from './output.ts';

/** The first line of a deploy: what is deployed where, with the progress right below it. */
export function printDeployContext(project: string, destination: string): void {
  process.stdout.write(
    `${pc.dim(sanitizeTerminalText(project))} ${pc.dim('→')} ${pc.blue(sanitizeTerminalText(destination))}\n`,
  );
}

export function printDeploySuccess(published = true): void {
  if (published) {
    printSuccess('Successfully deployed!');
  }
}

type DeploySummaryDetails = {
  /** The names below the project's own hostname, when `routing.subdomains` is on. */
  subdomains?: ProjectSubdomains;
  certificateWarning?: string;
  workerName?: string;
  workers?: number;
  assets?: number;
  unchangedAssets?: number;
  typeLabel?: string;
  migrations?: number;
  d1MigrationsCurrent?: boolean;
  cronJobs?: number;
  queues?: number;
  /** For an app with Sandboxes: its images besides the default, and the size without a choice. */
  sandbox?: { images: ReadonlyArray<string>; instanceType: SandboxInstanceType } | undefined;
  prerenderedPages?: number;
  ssr?: boolean;
  revalidate?: number | Record<string, number>;
  framework?: string | true;
  /** Every way in for other apps. */
  calledBy?: ReadonlyArray<AppCallEntryPoint>;
  /** How long the deploy took, from `DeployProgress.timing()`. */
  timing?: DeployTiming;
};

/** The box that closes a deploy, titled with the deployed URL when there is one. */
export function printDeploySummary(details: DeploySummaryDetails, url?: string): void {
  if (details.certificateWarning && !details.subdomains?.certificateWarning) {
    log.warn(details.certificateWarning);
  }
  note(formatDeploySummary(details), url);
}

/** A duration in the summary: `215ms`, `2.4s`, `48s` or `3m 7s`. */
export function formatSummaryDuration(ms: number): string {
  // Rounded first, so 59.96 seconds reads as `1m 0s`, not `60s`.
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) {
    return formatDuration(ms);
  }
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

/** Each phase with its time, the slowest in yellow so it is clear where the time went (all of them on a tie). */
function formatPhases(timing: DeployTiming): string {
  const slowest = Math.max(...timing.phases.map(({ ms }) => ms));
  return timing.phases
    .map(({ phase, ms }) => {
      const took = formatSummaryDuration(ms);
      return `${pc.dim(phase)} ${timing.phases.length > 1 && ms === slowest ? pc.yellow(took) : took}`;
    })
    .join(pc.dim(' · '));
}

/** `count` in bold, followed by `text`. */
function counted(count: number, text: string): string {
  return `${pc.bold(String(count))} ${text}`;
}

/**
 * Only include counts confirmed by the deployment target. Each line is a dim label and its
 * value, with counts in bold and the time in green.
 */
export function formatDeploySummary(details: DeploySummaryDetails): string {
  const rows: Array<[label: string, value: string]> = [];
  if (details.subdomains) {
    const { hostname, certificateWarning } = details.subdomains;
    const unchecked =
      certificateWarning || details.certificateWarning
        ? `${pc.dim(' · ')}${pc.yellow('certificate not checked')}`
        : '';
    rows.push(['Subdomains', pc.bold(hostname) + unchecked]);
  }
  if (details.typeLabel) {
    rows.push(['Type', details.typeLabel]);
  }
  if (details.framework) {
    rows.push(['Framework', details.framework === true ? 'framework mode' : details.framework]);
  }

  const worker: Array<string> = [];
  if (details.workerName) {
    worker.push(pc.cyan(details.workerName));
  }
  if (details.workers !== undefined) {
    worker.push(counted(details.workers, details.workers === 1 ? 'module' : 'modules'));
  }
  if (worker.length) {
    rows.push(['Worker', worker.join(pc.dim(' · '))]);
  }
  if (details.assets !== undefined) {
    let assets = counted(details.assets, details.assets === 1 ? 'file' : 'files');
    if (details.unchangedAssets) {
      assets += pc.dim(
        ` (${details.unchangedAssets} unchanged, ${details.assets - details.unchangedAssets} uploaded)`,
      );
    }
    rows.push(['Assets', assets]);
  }

  if (details.calledBy?.length) {
    rows.push(['Called by', formatAppCallEntryPoints(details.calledBy, ['method', 'path'])]);
  }

  const migrations: Array<string> = [];
  if (details.migrations) {
    migrations.push(counted(details.migrations, 'applied'));
  }
  if (details.d1MigrationsCurrent) {
    migrations.push(pc.green('D1 up to date'));
  }
  if (migrations.length) {
    rows.push(['Migrations', migrations.join(pc.dim(' · '))]);
  }
  if (details.cronJobs) {
    rows.push(['Cron jobs', counted(details.cronJobs, 'scheduled')]);
  }
  if (details.queues) {
    rows.push(['Queues', counted(details.queues, 'configured')]);
  }
  if (details.sandbox) {
    const { images, instanceType } = details.sandbox;
    const size = `${pc.bold(formatSandboxInstanceType(instanceType))} unless the code picks a size`;
    if (images.length > 0) {
      rows.push(['Sandbox', ['default', ...images].map((name) => pc.cyan(name)).join(', ')]);
    }
    rows.push([images.length > 0 ? '' : 'Sandbox', size]);
  }
  if (details.prerenderedPages) {
    rows.push(['Pages', counted(details.prerenderedPages, 'prerendered')]);
  }

  const rendering: Array<string> = [];
  if (details.ssr) {
    rendering.push('SSR');
  }
  if (details.revalidate) {
    rendering.push(
      typeof details.revalidate === 'number'
        ? `ISR every ${pc.bold(`${details.revalidate}s`)}`
        : `ISR on ${formatCountBold(Object.keys(details.revalidate).length, 'path rule')}`,
    );
  }
  if (rendering.length) {
    rows.push(['Rendering', rendering.join(pc.dim(' · '))]);
  }

  if (details.timing) {
    rows.push(['Took', pc.green(pc.bold(formatSummaryDuration(details.timing.totalMs)))]);
    if (details.timing.phases.length) {
      rows.push(['Steps', formatPhases(details.timing)]);
    }
  }

  const width = Math.max(...rows.map(([label]) => label.length));
  const indent = `\n${' '.repeat(width + 2)}`;
  return rows
    .map(([label, value]) => `${pc.dim(label.padEnd(width))}  ${value.replaceAll('\n', indent)}`)
    .join('\n');
}
