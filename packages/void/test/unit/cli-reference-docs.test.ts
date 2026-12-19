import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vite-plus/test';
import { commandUsage, optionLabel, visibleOptions } from '../../src/cli/cli-command.ts';
import type { CliCommand } from '../../src/cli/cli-command.ts';
import { commandSummary } from '../../src/cli/command-help.ts';
import { voidCommand } from '../../src/cli/commands.ts';

// The command reference in docs/reference/cli.md is rendered from the command table, between
// markers, with hand-written prose around it. Run with UPDATE_CLI_REFERENCE=1 to rewrite it.

const page = fileURLToPath(new URL('../../../../docs/reference/cli.md', import.meta.url));
const START = '<!-- cli-reference:start -->';
const END = '<!-- cli-reference:end -->';

function renderReference(): string {
  const sections: Array<string> = [];
  for (const [name, command] of Object.entries(voidCommand.subcommands ?? {})) {
    if (name === 'help') {
      continue;
    }
    sections.push(`### \`void ${name}\` {#void-${name}}`, '', commandSummary(command), '');
    if (command.run || !command.subcommands) {
      sections.push(...renderCommand([name], command));
    }
    for (const [path, leaf] of leaves([name], command)) {
      sections.push(
        `#### \`void ${path.join(' ')}\` {#void-${path.join('-')}}`,
        '',
        commandSummary(leaf),
        '',
        ...renderCommand(path, leaf),
      );
    }
  }
  return sections.join('\n').trimEnd();
}

/** Every runnable command below a group, depth first. */
function leaves(
  path: Array<string>,
  command: CliCommand,
): Array<[path: Array<string>, command: CliCommand]> {
  return Object.entries(command.subcommands ?? {}).flatMap(([name, child]) => [
    ...(child.run || !child.subcommands
      ? [[[...path, name], child] as [Array<string>, CliCommand]]
      : []),
    ...leaves([...path, name], child),
  ]);
}

function renderCommand(path: Array<string>, command: CliCommand): Array<string> {
  const options = visibleOptions(command);
  return [
    '```',
    ...commandUsage(path, command),
    '```',
    '',
    ...(options.length > 0
      ? [
          '| Option | Description |',
          '| --- | --- |',
          ...options.map(
            ([name, option]) =>
              `| \`${cell(optionLabel(name, option))}\` | ${cell(option.description)} |`,
          ),
          '',
        ]
      : []),
  ];
}

function cell(text: string): string {
  return text.replaceAll('|', String.raw`\|`);
}

/** Table rows without the padding the formatter adds. */
function normalize(markdown: string): string {
  return markdown
    .split('\n')
    .map((line) =>
      line.startsWith('|')
        ? line
            .split(/(?<!\\)\|/)
            .map((part) => (/^[\s:-]+$/.test(part) && part.includes('-') ? '---' : part.trim()))
            .join('|')
        : line.trimEnd(),
    )
    .join('\n')
    .trim();
}

// The Command Groups table is hand-written, because the grouping and the pages are. A command
// without a row has no page that explains when to use it.
it('gives every command a row in the Command Groups table', async () => {
  const text = await readFile(page, 'utf8');
  const start = text.indexOf('## Command Groups');
  expect(start).toBeGreaterThan(-1);
  const listed = text
    .slice(start, text.indexOf('\n## ', start + 1))
    .split('\n')
    .filter((line) => line.startsWith('| `'))
    .flatMap((row) => row.split('|')[1].match(/[\w-]+/g) ?? []);
  const commands = Object.keys(voidCommand.subcommands ?? {}).filter((name) => name !== 'help');
  expect(listed.sort()).toEqual(commands.sort());
});

it('matches the command reference in docs/reference/cli.md', async () => {
  const text = await readFile(page, 'utf8');
  const start = text.indexOf(START);
  const end = text.indexOf(END);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  const rendered = renderReference();
  if (process.env.UPDATE_CLI_REFERENCE) {
    await writeFile(
      page,
      `${text.slice(0, start + START.length)}\n\n${rendered}\n\n${text.slice(end)}`,
    );
    return;
  }
  expect(
    normalize(text.slice(start + START.length, end)),
    'docs/reference/cli.md is out of date; rerun this test with UPDATE_CLI_REFERENCE=1',
  ).toBe(normalize(rendered));
});
