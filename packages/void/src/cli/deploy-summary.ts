import { formatCountBold, note, pc, printSuccess, sanitizeTerminalText } from './output.ts';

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
  workerName?: string;
  workers?: number;
  assets?: number;
  unchangedAssets?: number;
  typeLabel?: string;
  migrations?: number;
  d1MigrationsCurrent?: boolean;
  cronJobs?: number;
  queues?: number;
  prerenderedPages?: number;
  ssr?: boolean;
  revalidate?: number | Record<string, number>;
  framework?: string | true;
};

/** The box that closes a deploy, titled with the deployed URL when there is one. */
export function printDeploySummary(details: DeploySummaryDetails, url?: string): void {
  note(formatDeploySummary(details), url);
}

/** Only include counts confirmed by the deployment target. */
export function formatDeploySummary(details: DeploySummaryDetails): string {
  const lines: Array<string> = [];
  if (details.workerName) {
    lines.push(`Worker: ${details.workerName}`);
  }

  const output: Array<string> = [];
  if (details.workers !== undefined) {
    output.push(formatCountBold(details.workers, 'worker module'));
  }
  if (details.assets !== undefined) {
    let assets = formatCountBold(details.assets, 'static asset');
    if (details.unchangedAssets) {
      assets += pc.dim(
        ` (${details.unchangedAssets} unchanged, ${details.assets - details.unchangedAssets} uploaded)`,
      );
    }
    output.push(assets);
  }
  if (details.typeLabel) {
    lines.push([details.typeLabel, output.join(', ')].filter(Boolean).join(' — '));
  } else if (output.length) {
    lines.push(output.join(', '));
  }

  if (details.migrations) {
    lines.push(`${formatCountBold(details.migrations, 'migration')} applied`);
  }
  if (details.d1MigrationsCurrent) {
    lines.push('D1 migrations up to date');
  }
  if (details.cronJobs) {
    lines.push(`${formatCountBold(details.cronJobs, 'cron job')} scheduled`);
  }
  if (details.queues) {
    lines.push(`${formatCountBold(details.queues, 'queue')} configured`);
  }
  if (details.prerenderedPages) {
    lines.push(`${formatCountBold(details.prerenderedPages, 'page')} prerendered`);
  }
  if (details.ssr) {
    lines.push('SSR enabled');
  }
  if (details.revalidate) {
    lines.push(
      typeof details.revalidate === 'number'
        ? `ISR revalidate: ${details.revalidate}s`
        : `ISR revalidate: ${formatCountBold(Object.keys(details.revalidate).length, 'path rule')}`,
    );
  }
  if (details.framework) {
    lines.push(details.framework === true ? 'Framework mode' : `Framework: ${details.framework}`);
  }
  return lines.join('\n');
}
