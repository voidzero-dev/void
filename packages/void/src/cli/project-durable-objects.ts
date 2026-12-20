import { CliCommandError } from './cli-command.ts';
import type { DurableObjectClassResponse } from './client.ts';
import { cancel, isCancel, text } from './interactive-prompts.ts';
import {
  dim,
  ensureUtc,
  formatCount,
  highlightCommands,
  log,
  note,
  pc,
  printSuccess,
  sanitizeTerminalText,
} from './output.ts';
import type { ProjectArgs } from './project-args.ts';
import { isInteractive, resolveTarget } from './project-security.ts';
import { DEFAULT_LIVE_CLASS } from './wrangler.ts';

type ProjectDurableObjectsArgs = Extract<ProjectArgs, { subcommand: 'durable-objects' }>;

/** Test seams for the prompt. */
type ProjectDurableObjectsDeps = {
  interactive?: boolean;
  /** What the user types to confirm; null when they cancel. */
  confirmName?: (className: string) => Promise<string | null>;
};

/** Older deployments the prompt lists before it counts the rest. */
const LISTED_DEPLOYMENTS = 25;

const AGE_UNITS = [
  ['day', 86_400_000],
  ['hour', 3_600_000],
  ['minute', 60_000],
] as const;

/** An age in words, such as `2 days ago`. */
function age(time: string | null): string {
  if (time === null) {
    return 'never';
  }
  const elapsed = Date.now() - Date.parse(ensureUtc(time));
  for (const [unit, ms] of AGE_UNITS) {
    if (elapsed >= ms) {
      return `${formatCount(Math.floor(elapsed / ms), unit)} ago`;
    }
  }
  return 'just now';
}

/** Where an app defines a class, which its generated name shows. */
function classSource(className: string): string {
  if (className.startsWith(DEFAULT_LIVE_CLASS)) {
    return 'void/live';
  }
  if (className.endsWith('Ws')) {
    return 'WebSocket route';
  }
  return className.endsWith('DurableObject') ? 'durable-objects/' : '';
}

function classTable(classes: ReadonlyArray<DurableObjectClassResponse>): Array<string> {
  const rows = [
    ['class', 'from', 'status', 'last deployed', 'rollback targets'],
    ...classes.map((entry) => [
      sanitizeTerminalText(entry.className),
      classSource(entry.className),
      entry.inUse ? 'in use' : 'unused',
      age(entry.lastDeployedAt),
      entry.inUse
        ? ''
        : entry.rollbackDeployments.length === 0
          ? 'none'
          : formatCount(entry.rollbackDeployments.length, 'deployment'),
    ]),
  ];
  const widths = rows[0].map((_, column) => Math.max(...rows.map((row) => row[column].length)));
  return rows.map((row, index) => {
    const cells = row.map((cell, column) => cell.padEnd(widths[column]));
    if (index === 0) {
      return dim(`  ${cells.join('   ')}`.trimEnd());
    }
    const color = classes[index - 1].inUse ? pc.green : pc.yellow;
    cells[2] = color(cells[2]);
    return `${color(classes[index - 1].inUse ? '●' : '○')} ${cells.join('   ').trimEnd()}`;
  });
}

async function confirmDeletion(
  entry: DurableObjectClassResponse,
  slug: string,
  deps: ProjectDurableObjectsDeps,
): Promise<boolean> {
  const { className, rollbackDeployments } = entry;
  const listed = rollbackDeployments.slice(0, LISTED_DEPLOYMENTS);
  const unlisted = rollbackDeployments.length - listed.length;
  note(
    [
      classSource(className) === 'WebSocket route'
        ? 'All data its WebSocket rooms saved'
        : `All data saved in ${className}`,
      ...(listed.length > 0
        ? [
            `Rollback to ${formatCount(rollbackDeployments.length, 'deployment')} that ${rollbackDeployments.length === 1 ? 'uses' : 'use'} it:`,
          ]
        : []),
      ...listed.map(({ id, deployedAt }) => `  ${sanitizeTerminalText(id)}   ${age(deployedAt)}`),
      ...(unlisted > 0 ? [`  and ${unlisted} more`] : []),
    ].join('\n'),
    `Deleting ${className} from ${slug} will permanently remove`,
  );
  if (deps.confirmName) {
    return (await deps.confirmName(className)) === className;
  }
  const typed = await text({
    message: `Type "${className}" to confirm deletion:`,
    validate(value) {
      if (value !== className) {
        return `Please type "${className}" exactly to confirm.`;
      }
    },
  });
  return !isCancel(typed);
}

export async function runProjectDurableObjectsCommand(
  root: string,
  args: ProjectDurableObjectsArgs,
  deps: ProjectDurableObjectsDeps = {},
): Promise<void> {
  if (args.action === 'delete' && !args.yes && (args.json || !isInteractive(deps))) {
    throw new Error(
      `project: Deleting ${args.className} can't be undone. Pass --yes to delete it without a prompt.`,
    );
  }
  const { client, projectId, slug } = await resolveTarget(root, args);

  if (args.action === 'list') {
    const result = await client.listDurableObjectClasses(projectId);
    if (args.json) {
      console.log(JSON.stringify(result));
      return;
    }
    const { classes, limit } = result;
    if (classes.length === 0) {
      console.log(`\n${slug} has no Durable Object classes.\n`);
      return;
    }
    const unused = classes.some(({ inUse }) => !inUse);
    console.log(
      [
        '',
        ...classTable(classes),
        '',
        `  ${slug} uses ${classes.length} of ${formatCount(limit, 'class', 'classes')}.${unused ? ' Unused classes keep their data until you delete them.' : ''}`,
        ...(unused
          ? [
              `${pc.blue('→')} ${highlightCommands('To delete one for good, run `void project durable-objects delete <class>`.')}`,
            ]
          : []),
        '',
      ].join('\n'),
    );
    return;
  }

  const { className } = args;
  if (!args.yes) {
    const { classes } = await client.listDurableObjectClasses(projectId);
    const entry = classes.find((candidate) => candidate.className === className);
    // Never send an unconfirmed delete for a class the platform lists: a deploy that stops using it
    // could go live first, and the platform would then delete it. One it doesn't list holds no
    // data, so there is nothing to confirm.
    if (entry?.inUse) {
      throw new CliCommandError(
        `project: ${className} is used by the live deployment. Remove it from the app and deploy, then delete it.`,
        'durable_object_class_in_use',
        409,
      );
    }
    if (entry) {
      console.log();
      if (!(await confirmDeletion(entry, slug, deps))) {
        cancel('Delete cancelled.');
        return;
      }
    }
  }
  const result = await client.deleteDurableObjectClass(projectId, className);
  if (args.json) {
    console.log(JSON.stringify(result));
    return;
  }
  if (!result.storageDeleted) {
    log.warn(
      "Cloudflare hasn't deleted the data yet. The class no longer counts, and the platform tries again every hour until the data is gone.",
    );
  }
  printSuccess(
    `Deleted ${className}. ${slug} now uses ${result.remaining} of ${formatCount(result.limit, 'class', 'classes')}.`,
  );
}
