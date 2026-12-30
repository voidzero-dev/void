import { PLATFORM_FLAG_FEATURES, platformFeatureSlug } from '@void/platform';
import type { PlatformFeatureNotice, PlatformFeatureWhenOff } from '@void/platform';
import { wrapAnsi } from 'fast-wrap-ansi';
import { confirm, isCancel } from './interactive-prompts.ts';
import type { OperatorArgs } from './operator-args.ts';
import { connectionOption } from './operator-auth.ts';
import { OperatorClientError } from './operator-client.ts';
import type { OperatorClient } from './operator-client.ts';
import { cleanLine, dim, formatCount, log, note, pc, printSuccess } from './output.ts';
import { findPlatformConnections } from './platform-registry.ts';

/** `POST /operator/v1/features/:name` with `dryRun`. */
type FeaturePreview = PlatformFeatureNotice &
  Readonly<{
    title: string;
    /** The title is a plural, such as `Custom domains`. */
    plural: boolean;
    /** False when the feature already was on or off. */
    changed: boolean;
    permissions: ReadonlyArray<string>;
    /** What the token also needs, which the platform can't check. */
    uncheckedPermissions?: ReadonlyArray<string>;
    platform: Readonly<{ name: string; domain: string }>;
    /** Whether the feature is on now. */
    current: 'on' | 'off';
    projects: ReadonlyArray<Readonly<{ id: string; slug: string }>>;
    /**
     * What the change does besides the setting. When `changed` is false, the feature is on without it,
     * and the same request does it.
     */
    work: ReadonlyArray<string>;
    /** For custom domains: the platform sets their fallback origin. An older one doesn't say. */
    setsFallbackOrigin?: true;
    /** Why the platform can't say what a feature needs that is on, such as custom domains. */
    setupProblem?: Readonly<{ code: string; message: string; details?: unknown }>;
    whenOff: PlatformFeatureWhenOff;
  }>;

const CUSTOM_DOMAINS = platformFeatureSlug('customDomains');

const WHEN_OFF: Readonly<Record<PlatformFeatureWhenOff['applies'], string>> = {
  now: 'within about a minute',
  'next-deploy': 'at the next deploy or rollback that uses it',
  'new-domains': 'for domains that a project adds from now on',
};

/** Names at most five projects, so the box stays readable. */
function projectList(projects: FeaturePreview['projects']): string {
  const names = projects.slice(0, 5).map(({ slug }) => cleanLine(slug));
  const more = projects.length - names.length;
  return `${names.join(', ')}${more > 0 ? ` and ${more} more` : ''}`;
}

function printPreview(preview: FeaturePreview, on: boolean): void {
  const {
    cost,
    permissions,
    platform,
    projectLimit,
    projects,
    uncheckedPermissions,
    warning,
    whenOff,
    work,
  } = preview;
  const title = cleanLine(preview.title);
  const rows: Array<[label: string, value: string]> = [
    ['Platform', `${cleanLine(platform.name)} (${cleanLine(platform.domain)})`],
  ];
  if (on) {
    if (permissions.length > 0) {
      rows.push(['Token', pc.green(`can reach ${title}`)]);
    }
    if (uncheckedPermissions?.length) {
      const names = uncheckedPermissions.map((permission) => cleanLine(permission)).join(' and ');
      rows.push(['', `also needs ${names}, which Void can't check`]);
    }
    rows.push(['Cost', cleanLine(cost)]);
    if (projectLimit) {
      rows.push(['Limit', cleanLine(projectLimit)]);
    }
    // It was on before, so what it starts again matters more.
    if (warning && work.length === 0) {
      rows.push(['Note', pc.yellow(cleanLine(warning))]);
    }
  } else {
    if (projects.length > 0) {
      rows.push([
        'Used by',
        `${formatCount(projects.length, 'project')}: ${projectList(projects)}`,
      ]);
    }
    const { applies, stops, because, keeps } = whenOff;
    rows.push(['Applies', WHEN_OFF[applies]]);
    if (stops) {
      rows.push(['Stops', cleanLine(because ? `${stops}. ${because}` : stops)]);
    }
    rows.push(['Stays', cleanLine(keeps)]);
  }
  rows.push(...work.map((entry): [string, string] => ['Also', cleanLine(entry)]));
  // A long value continues below itself. The box takes 6 columns, and the labels take 10.
  const width = Math.max((process.stderr.columns || 80) - 16, 20);
  note(
    rows
      .map(([label, value]) => {
        const lines = wrapAnsi(value, width).split('\n');
        return `${dim(label.padEnd(8))}  ${lines.join(`\n${' '.repeat(10)}`)}`;
      })
      .join('\n'),
    pc.bold(preview.changed ? `Turn ${on ? 'on' : 'off'} ${title}` : `Repair ${title}`),
    { output: process.stderr },
  );
}

/** `upgrade` names the platform by its saved ID. It has no `--connection`. */
function upgradeCommand(connection: string): string {
  return `void platform upgrade${connection ? ` ${findPlatformConnections(connection)[0].id}` : ''}`;
}

/** A platform from before feature settings has no such route. */
function platformTooOld(slug: string, on: boolean, connection: string): OperatorClientError {
  // `upgrade --custom-domains` turns them on without their fallback origin.
  const flag =
    on && slug !== CUSTOM_DOMAINS
      ? PLATFORM_FLAG_FEATURES.find(({ capability }) => platformFeatureSlug(capability) === slug)
          ?.flag
      : undefined;
  const command = upgradeCommand(connection);
  const upgrade = flag
    ? `Upgrade it with \`${command} ${flag.name}\`, which also turns the feature on.`
    : `Upgrade it with \`${command}\`, then try again.`;
  return new OperatorClientError(
    `This platform is older than \`void platform feature\`. ${upgrade} Nothing changed.`,
    'unsupported',
  );
}

/** A refusal with the command that comes first, when the API can't name it for every client. */
function withNextCommand(
  error: OperatorClientError,
  slug: string,
  on: boolean,
  connection: string,
): OperatorClientError {
  if (error.status === 404) {
    return platformTooOld(slug, on, connection);
  }
  const { code, message, status, details } = error;
  const requires = (details as { requires?: string } | undefined)?.requires;
  return requires
    ? new OperatorClientError(
        `${message} Run: void platform feature ${cleanLine(requires)} on${connectionOption(connection)}`,
        code,
        status,
        details,
      )
    : error;
}

/** `void platform feature <name> <on|off>`. */
export async function runFeatureCommand(client: OperatorClient, args: OperatorArgs): Promise<void> {
  const { state } = args.body;
  if (state !== 'on' && state !== 'off') {
    throw new Error('platform: Usage: void platform feature <name> <on|off>.');
  }
  const on = state === 'on';
  const slug = decodeURIComponent(args.path.slice('/features/'.length));
  const send = (body: Record<string, unknown>) =>
    client
      .request(args.path, { method: 'POST', body, timeoutMs: args.timeoutMs })
      .catch((error: unknown) => {
        throw error instanceof OperatorClientError
          ? withNextCommand(error, slug, on, args.connection)
          : error;
      });

  const response = await send({ state, dryRun: true });
  const preview = response as FeaturePreview;
  if (on && slug === CUSTOM_DOMAINS && !preview.setsFallbackOrigin) {
    throw new OperatorClientError(
      `This version of the platform can't set the fallback origin that custom domains need. Upgrade it with \`${upgradeCommand(args.connection)}\`, then try again. Nothing changed.`,
      'unsupported',
    );
  }
  if (args.plan && preview.setupProblem) {
    const { code, message, details } = preview.setupProblem;
    throw new OperatorClientError(message, code, undefined, details);
  }
  const title = cleanLine(preview.title);
  const titleIs = `${title} ${preview.plural ? 'are' : 'is'}`;
  const isRepair = !preview.changed && preview.work.length > 0;
  const isAsked = preview.changed || isRepair;
  if (args.plan && args.json) {
    console.log(JSON.stringify(response));
    return;
  }
  const asks = isAsked && !args.plan && !args.yes;
  // On stderr, so with --json stdout still only has the result.
  if (isAsked && (asks || !args.json)) {
    printPreview(preview, on);
  }
  if (args.plan) {
    if (!preview.changed) {
      log.info(`${titleIs} already ${state}.`);
    }
    if (isAsked) {
      log.info('Nothing changed.');
    }
    return;
  }
  if (asks) {
    const confirmed = await confirm({
      message: isRepair
        ? `${titleIs} on without this setup. Repair ${preview.plural ? 'them' : 'it'}?`
        : `Turn ${preview.plural ? 'them' : 'it'} ${state}?`,
      initialValue: on,
      output: process.stderr,
    });
    if (isCancel(confirmed) || !confirmed) {
      throw new OperatorClientError('Cancelled.', 'cancelled');
    }
  }
  // Also when nothing changes, because it sends a setting again that didn't reach the Workers. The
  // platform compares what was shown, so this never changes more than that.
  const result = await send({
    state,
    confirmed: {
      current: preview.current,
      projects: preview.projects.map(({ id }) => id),
      work: preview.work,
      // Says that this CLI shows a repair. The platform makes none without it.
      ...(isRepair ? { repair: true } : {}),
    },
  });
  if (args.json) {
    console.log(JSON.stringify(result));
    return;
  }
  if (result.published !== true) {
    log.warn(
      `${titleIs} saved as ${state}, but Void couldn't tell the platform's Workers yet. It tries again within a few minutes. Running this command again also does.`,
    );
    return;
  }
  printSuccess(
    result.changed === true
      ? `${titleIs} ${state}. ${preview.plural ? 'They reach' : 'It reaches'} every location within about a minute.`
      : result.repaired === true
        ? 'Void set the fallback origin.'
        : `${titleIs} already ${state}.`,
  );
}
