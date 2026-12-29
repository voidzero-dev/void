import {
  CliCommandError,
  missingSubcommandError,
  optionLabel,
  parseCliInput,
  resolveCliCommand,
} from './cli-command.ts';
import type { CliCommand, CliInput, CliResolution } from './cli-command.ts';
import { formatCloudflareUserMessage } from './cloudflare-user-output.ts';
import type { SubcommandDef, SubcommandResult } from './subcommand-prompt.ts';

/** Runs the command an argument list names, and reports its errors. */
export async function runCli(root: CliCommand, argv: ReadonlyArray<string>): Promise<void> {
  let current = argv;
  try {
    let resolution = resolveCliCommand(root, current);
    while (
      resolution.kind === 'command' &&
      resolution.command.subcommands &&
      !resolution.command.run
    ) {
      // A group without a subcommand: pick one from the menu, or show the group's help.
      const { path, command, rest } = resolution;
      if (wantsJson(current)) {
        throw missingSubcommandError(path, command);
      }
      if (!process.stdin.isTTY) {
        resolution = { kind: 'help', path };
        break;
      }
      const subcommands = await pickSubcommand(path, command);
      current = [...path, ...subcommands, ...rest];
      resolution = resolveCliCommand(root, current);
    }
    if (resolution.kind === 'help') {
      const { printCommandHelp, printGlobalHelp } = await import('./command-help.ts');
      if (resolution.path.length === 0) {
        printGlobalHelp(root);
      } else {
        printCommandHelp(root, resolution.path);
      }
      return;
    }
    await prepareRun(resolution, current).run();
  } catch (error) {
    await reportCliError(error, current);
  }
}

/** A resolved command's parsed input, ready to run. */
type PreparedCliRun = { readonly input: CliInput; readonly run: () => Promise<void> };

/** Parses a resolved command's arguments. A group without `run` needs a subcommand. */
function prepareRun(
  resolution: Extract<CliResolution, { kind: 'command' }>,
  argv: ReadonlyArray<string>,
): PreparedCliRun {
  const { path, command, rest } = resolution;
  const run = command.run?.bind(command);
  if (!run) {
    throw missingSubcommandError(path, command);
  }
  const input = parseCliInput(path, command, rest, { root: process.cwd(), argv });
  return { input, run: () => run(input) };
}

/** Parses an argument list into the input its command's `run` receives, as `void` would. */
export function parseCliArgs(root: CliCommand, argv: ReadonlyArray<string>): CliInput {
  const resolution = resolveCliCommand(root, argv);
  if (resolution.kind === 'help') {
    throw new Error(`Expected a command, not a help request: ${argv.join(' ')}`);
  }
  return prepareRun(resolution, argv).input;
}

/** `--json` asks for JSON results, and errors as JSON too. */
function wantsJson(argv: ReadonlyArray<string>): boolean {
  const end = argv.includes('--') ? argv.indexOf('--') : argv.length;
  return argv.slice(0, end).includes('--json');
}

async function pickSubcommand(
  path: ReadonlyArray<string>,
  command: CliCommand,
): Promise<Array<string>> {
  const { log } = await import('./output.ts');
  if (path.length === 0) {
    const { printVoidHeader } = await import('./command-help.ts');
    printVoidHeader();
  }
  if (command.prompt?.intro) {
    log.info(command.prompt.intro);
  }
  const { promptSubcommand } = await import('./subcommand-prompt.ts');
  const subcommands = command.subcommands ?? {};
  const result = await promptSubcommand(path.join(' '), subcommandMenu(command));
  if (!result) {
    process.exit(0);
  }
  return menuChoiceArgs(result, subcommands[result.subcommand]);
}

/** The interactive menu's entries for a group's subcommands. */
export function subcommandMenu(group: CliCommand): Array<SubcommandDef> {
  return Object.entries(group.subcommands ?? {}).map(([name, command]) => menuEntry(name, command));
}

function menuEntry(name: string, command: CliCommand): SubcommandDef {
  const flags = Object.entries(command.options ?? {}).flatMap(([optionName, option]) =>
    option.prompt
      ? [
          {
            name: `--${optionName}`,
            description: option.description,
            ...(option.type === 'string'
              ? { arg: optionLabel(optionName, option).split(' ')[1] }
              : {}),
          },
        ]
      : [],
  );
  const hint =
    command.prompt?.hint ??
    (command.subcommands ? Object.keys(command.subcommands).join(' | ') : undefined);
  return {
    name,
    description: command.description,
    ...(hint ? { hint } : {}),
    ...(!command.subcommands && command.args?.length ? { arg: command.args.join(' ') } : {}),
    ...(flags.length > 0 ? { flags } : {}),
    ...(command.prompt?.followUp ? { followUp: command.prompt.followUp } : {}),
  };
}

/** The arguments a menu choice stands for. */
export function menuChoiceArgs(result: SubcommandResult, command: CliCommand): Array<string> {
  const args = [result.subcommand];
  if (result.arg) {
    // One input line holds every positional argument; the last one keeps the rest as typed.
    const count = command.args?.some((spec) => spec.includes('...'))
      ? Infinity
      : (command.args?.length ?? 1);
    let remaining = result.arg.trimStart();
    const word = /^(\S+)\s+(?=\S)/;
    let match = word.exec(remaining);
    while (args.length < count && match) {
      args.push(match[1]);
      remaining = remaining.slice(match[0].length);
      match = word.exec(remaining);
    }
    args.push(remaining.trimEnd());
  }
  args.push(...(result.extraArgs ?? []));
  for (const [flag, value] of Object.entries(result.flags ?? {})) {
    args.push(flag, ...(typeof value === 'string' ? [value] : []));
  }
  return args;
}

/** Prints an error on stderr, as one JSON object with `--json`, and exits 1. */
async function reportCliError(error: unknown, argv: ReadonlyArray<string>): Promise<never> {
  await printCliError(error, wantsJson(argv));
  process.exit(1);
}

/** Prints a failed command's error on stderr: as one JSON object with `json`, else as text. */
export async function printCliError(error: unknown, json: boolean): Promise<void> {
  const { OperatorClientError } = await import('./operator-client.ts');
  const message = formatCloudflareUserMessage(
    error instanceof Error ? error.message : String(error),
  );
  if (json) {
    const { PlatformApiError } = await import('./client.ts');
    process.stderr.write(
      `${JSON.stringify(
        error instanceof OperatorClientError
          ? { ...error.toJSON(), message }
          : error instanceof CliCommandError
            ? // A refusal's details (urgent blockers, a closed request's state) stay in the JSON.
              { ...error.details, error: error.code, message, ...statusField(error.status) }
            : error instanceof PlatformApiError
              ? // A platform refusal has a status; one from an older platform may have no code.
                { error: error.code ?? 'request_failed', message, status: error.status }
              : { error: 'invalid_command', message },
      )}\n`,
    );
  } else {
    const { log, unwrappedOutput } = await import('./output.ts');
    const text =
      error instanceof OperatorClientError && error.details !== undefined
        ? `${message}\n${error.partial ? 'Partial result' : 'Details'}:\n${JSON.stringify(error.details, null, 2)}`
        : message;
    // A line break inside a command in backticks would split it when it's pasted.
    const hasCommand = [...text.matchAll(/`([^`\n]+)`/g)].some(([, code]) => code.includes(' '));
    log.error(text, hasCommand ? { output: unwrappedOutput(text, process.stderr) } : undefined);
  }
}

function statusField(status: number | undefined): { status?: number } {
  return status === undefined ? {} : { status };
}
