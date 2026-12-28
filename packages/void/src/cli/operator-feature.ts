import { PLATFORM_FLAG_FEATURES, platformFeatureSlug } from '@void/platform';
import type { PlatformFeatureWhenOff } from '@void/platform';
import { confirm, isCancel } from './interactive-prompts.ts';
import type { OperatorArgs } from './operator-args.ts';
import { OperatorClientError } from './operator-client.ts';
import type { OperatorClient } from './operator-client.ts';
import { cleanLine, dim, formatCount, log, note, pc, printSuccess } from './output.ts';

/** `POST /operator/v1/features/:name` with `dryRun`. */
type FeaturePreview = Readonly<{
  title: string;
  /** The title is a plural, such as `Custom domains`. */
  plural: boolean;
  /** False when the feature already was on or off. */
  changed: boolean;
  cost: string;
  permissions: ReadonlyArray<string>;
  /** What the token also needs, which the platform can't check. */
  uncheckedPermissions?: ReadonlyArray<string>;
  platform: Readonly<{ name: string; domain: string }>;
  /** Whether the feature is on now. */
  current: 'on' | 'off';
  projects: ReadonlyArray<Readonly<{ id: string; slug: string }>>;
  /**
   * What the change does besides the setting. When `changed` is false, the feature is on without it,
   * and it can be repaired.
   */
  work: ReadonlyArray<string>;
  whenOff: PlatformFeatureWhenOff;
}>;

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
  const { cost, permissions, platform, projects, uncheckedPermissions, whenOff, work } = preview;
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
  note(
    rows.map(([label, value]) => `${dim(label.padEnd(8))}  ${value}`).join('\n'),
    pc.bold(preview.changed ? `Turn ${on ? 'on' : 'off'} ${title}` : `Repair ${title}`),
    { output: process.stderr },
  );
}

/** A platform from before feature settings has no such route. */
function platformTooOld(slug: string, on: boolean): OperatorClientError {
  const flag = PLATFORM_FLAG_FEATURES.find(
    ({ capability }) => platformFeatureSlug(capability) === slug,
  )?.flag;
  const upgrade =
    on && flag
      ? `Upgrade it with \`void platform upgrade ${flag.name}\`, which also turns the feature on.`
      : 'Upgrade it with `void platform upgrade`, then try again.';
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
): OperatorClientError {
  if (error.status === 404) {
    return platformTooOld(slug, on);
  }
  const { code, message, status, details } = error;
  const requires = (details as { requires?: string } | undefined)?.requires;
  return requires
    ? new OperatorClientError(
        `${message} Run: void platform feature ${cleanLine(requires)} on`,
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
  const send = (path: string, body: Record<string, unknown>) =>
    client
      .request(path, { method: 'POST', body, timeoutMs: args.timeoutMs })
      .catch((error: unknown) => {
        throw error instanceof OperatorClientError ? withNextCommand(error, slug, on) : error;
      });

  const response = await send(args.path, { state, dryRun: true });
  const preview = response as FeaturePreview;
  const title = cleanLine(preview.title);
  const titleIs = `${title} ${preview.plural ? 'are' : 'is'}`;
  const isRepair = !preview.changed && preview.work.length > 0;
  const isAsked = preview.changed || isRepair;
  if (args.plan && args.json) {
    console.log(JSON.stringify(response));
    return;
  }
  if (isAsked && !args.json) {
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
  if (isAsked && !args.yes) {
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
  const result = isRepair
    ? await send(`${args.path}/fallback-origin`, {})
    : await send(args.path, {
        state,
        confirmed: {
          current: preview.current,
          projects: preview.projects.map(({ id }) => id),
          work: preview.work,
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
        ? `${title} ${preview.plural ? 'were' : 'was'} already on. Void repaired the setup in Cloudflare.`
        : `${titleIs} already ${state}.`,
  );
}
