import { note, outro } from '@voidzero-dev/vite-plus-prompts';
import { getOwnVersion } from './agents.ts';
import { asciiArts } from './ascii.ts';
import {
  commandLabel,
  commandUsage,
  findCliCommand,
  optionLabel,
  visibleOptions,
} from './cli-command.ts';
import type { CliCommand } from './cli-command.ts';
import { categoryTitle, formatUrl, helpLine, pc, sectionTitle } from './output.ts';

/** A help page's opening paragraph. */
export function commandSummary(command: CliCommand): string {
  return command.summary ?? `${command.description}.`;
}

export function printCommandHelp(root: CliCommand, path: ReadonlyArray<string>): void {
  const command = findCliCommand(root, path);
  if (!command || path.length === 0) {
    throw new Error(`Unknown help topic: ${path.length === 0 ? 'help' : path.join(' ')}`);
  }
  const lines = [
    commandSummary(command),
    '',
    categoryTitle('Usage'),
    ...commandUsage(path, command).map((usage) => `  ${usage}`),
  ];
  const sections: Array<[title: string, rows: Array<readonly [string, string]>]> = [
    [
      'Commands',
      Object.entries(command.subcommands ?? {}).map(([name, subcommand]) => [
        commandLabel(name, subcommand),
        subcommand.description,
      ]),
    ],
    [
      'Options',
      visibleOptions(command).map(([name, option]) => [
        optionLabel(name, option),
        option.description,
      ]),
    ],
    ['Examples', [...(command.examples ?? [])]],
  ];
  for (const [title, rows] of sections) {
    if (rows.length > 0) {
      lines.push('', categoryTitle(title), ...rows.map(([label, text]) => helpLine(label, text)));
    }
  }
  if (command.subcommands) {
    lines.push('', `Run \`void help ${path.join(' ')} <command>\` for command-specific help.`);
  }
  note(lines.join('\n'), sectionTitle(`void ${path.join(' ')}`));
}

export function printGlobalHelp(root: CliCommand): void {
  printVoidHeader();
  const lines: Array<string> = [];
  for (const [name, command] of Object.entries(root.subcommands ?? {})) {
    if (name === 'help') {
      continue;
    }
    if (command.subcommands) {
      lines.push(categoryTitle(name));
      for (const [childName, child] of Object.entries(command.subcommands)) {
        lines.push(helpLine(`void ${name} ${commandLabel(childName, child)}`, child.description));
      }
    } else {
      lines.push(helpLine(`void ${commandLabel(name, command)}`, command.description));
      for (const [optionName, option] of visibleOptions(command)) {
        lines.push(helpLine(`  ${optionLabel(optionName, option)}`, option.description));
      }
    }
    lines.push('');
  }
  note(
    [
      ...lines,
      categoryTitle('help'),
      helpLine('void help <command>', 'Show command-specific help'),
      helpLine('void <command> --help', 'Show command-specific help'),
    ].join('\n'),
    sectionTitle('Commands'),
  );
  note(
    [
      helpLine('VOID_TOKEN', 'Auth token (or use `void account login`)'),
      helpLine('VOID_PROJECT', 'Deploy target project name override'),
    ].join('\n'),
    sectionTitle('Environment'),
  );
  outro(formatUrl('https://void.cloud'));
}

export function printVoidHeader(): void {
  const version = getOwnVersion();
  const art = asciiArts[Math.floor(Math.random() * asciiArts.length)];
  console.log(pc.blue(`${art}  v${version}\n`));
}
