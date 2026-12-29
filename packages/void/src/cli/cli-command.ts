// One definition per CLI command. Parsing, help pages, the interactive menu, error output and
// the CLI reference docs all read this table. Keep this module free of heavy imports: every
// `void` invocation loads it, and command code loads lazily from each command's `run`.

import { parseArgs } from 'node:util';

export type CliOption = {
  readonly type: 'string' | 'boolean';
  readonly description: string;
  /** The value's placeholder in help, such as `<path>`. Defaults to the choices or `<value>`. */
  readonly value?: string;
  readonly short?: string;
  /** Repeatable; the values arrive as an array. Otherwise the last value wins. */
  readonly multiple?: boolean;
  /** A repeat is an error, for options where one is likely a mistake, such as `--project`. */
  readonly once?: boolean;
  /** Free text that may start with `-`, as in `--reason "-scanner down"`. */
  readonly dashValue?: boolean;
  /** The only values accepted. */
  readonly choices?: ReadonlyArray<string>;
  /** Accept a blank string, which otherwise counts as a missing value. */
  readonly allowEmpty?: boolean;
  /** Offer the option as a toggle when the command is picked from the interactive menu. */
  readonly prompt?: boolean;
  /** Accepted, but left out of help and docs: a retired option kept for old scripts. */
  readonly hidden?: boolean;
};

type CliOptions = Readonly<Record<string, CliOption>>;

/** What the interactive menu asks after a command is picked. */
export type CliPromptFollowUp =
  | {
      type: 'multi-select';
      flag: string;
      options: Array<{ value: string; label: string; selected?: boolean }>;
    }
  | { type: 'repeat-input'; placeholder: string };

type CliCommandFields<Options extends CliOptions, Args extends ReadonlyArray<string>> = {
  /** One line without a final period, for command lists, the menu and docs. */
  readonly description: string;
  /** The help page's opening paragraph. Defaults to the description. */
  readonly summary?: string;
  /** Positional arguments: `<name>` required, `[name]` optional, `...` for the rest. */
  readonly args?: Args;
  /** Arguments that are free text, which may start with `-` or be empty, such as a flag value. */
  readonly dashArgs?: ReadonlyArray<ArgName<Args[number]>>;
  readonly options?: Options;
  /** Usage lines, when one synopsis built from the arguments doesn't describe the command. */
  readonly usage?: ReadonlyArray<string>;
  readonly examples?: ReadonlyArray<readonly [command: string, description: string]>;
  readonly subcommands?: Readonly<Record<string, CliCommand>>;
  /** What to tell someone who types a subcommand that older versions had. Help leaves it out. */
  readonly removedSubcommands?: Readonly<Record<string, string>>;
  /** Runs the command. A group with `run` also runs without a subcommand. */
  // A method, so a command typed from its options still counts as a `CliCommand`.
  run?(input: TypedCliInput<Options, Args>): Promise<void>;
  /** The interactive menu: a hint after the name, a note before the choices, a follow-up. */
  readonly prompt?: {
    readonly hint?: string;
    readonly intro?: string;
    readonly followUp?: CliPromptFollowUp;
  };
};

export type CliCommand = Omit<
  CliCommandFields<CliOptions, ReadonlyArray<string>>,
  'run' | 'dashArgs'
> & {
  readonly dashArgs?: ReadonlyArray<string>;
  run?(input: CliInput): Promise<void>;
};

/**
 * Mark every option of a command and its subcommands `once`, for a group where any repeated
 * option is refused, such as the platform operator commands.
 */
export function refuseRepeatedOptions(command: CliCommand): CliCommand {
  const { options, subcommands } = command;
  return {
    ...command,
    ...(options && {
      options: Object.fromEntries(
        Object.entries(options).map(([name, option]) => [name, { ...option, once: true }]),
      ),
    }),
    ...(subcommands && {
      subcommands: Object.fromEntries(
        Object.entries(subcommands).map(([name, sub]) => [name, refuseRepeatedOptions(sub)]),
      ),
    }),
  };
}

type OptionValue<Option extends CliOption> = Option['type'] extends 'boolean'
  ? boolean
  : Option['multiple'] extends true
    ? Array<string>
    : Option['choices'] extends ReadonlyArray<infer Choice>
      ? Choice
      : string;

type ArgName<Spec extends string> = Spec extends `${'<' | '['}${infer Name}...${'>' | ']'}`
  ? Name
  : Spec extends `${'<' | '['}${infer Name}${'>' | ']'}`
    ? Name
    : never;

type ArgValue<Spec extends string> = Spec extends `${string}...${string}`
  ? Array<string>
  : Spec extends `<${string}>`
    ? string
    : string | undefined;

/**
 * A refusal whose `--json` report keeps a machine-readable code, the HTTP status and
 * details such as blockers, instead of the generic `invalid_command`.
 */
export class CliCommandError extends Error {
  readonly code: string;
  readonly status: number | undefined;
  readonly details: Record<string, unknown>;
  constructor(
    message: string,
    code: string,
    status: number | undefined,
    details: Record<string, unknown> = {},
  ) {
    super(message);
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

/** A parsed command line. Shared converters read values and arguments by name. */
export type CliInput = {
  /** The project directory: where the command runs. */
  readonly root: string;
  /** Every argument after `void`, for commands that rerun themselves in a child process. */
  readonly argv: ReadonlyArray<string>;
  /** The command names, such as `['db', 'execute']`. */
  readonly path: ReadonlyArray<string>;
  readonly values: { readonly [name: string]: unknown };
  readonly args: { readonly [name: string]: unknown };
};

/** The arguments that give these options to a command, for a command line to print. */
export function optionArguments(values: CliInput['values']): Array<string> {
  return Object.entries(values).flatMap(([name, value]) =>
    value === true
      ? [`--${name}`]
      : [value]
          .flat()
          .filter((item) => typeof item === 'string')
          // A value that starts with a dash would read as the next option.
          .flatMap((item) => (item.startsWith('-') ? [`--${name}=${item}`] : [`--${name}`, item])),
  );
}

/** A command's `run` input, typed from its options and arguments. */
type TypedCliInput<Options extends CliOptions, Args extends ReadonlyArray<string>> = Omit<
  CliInput,
  'values' | 'args'
> & {
  readonly values: { readonly [Name in keyof Options]?: OptionValue<Options[Name]> };
  readonly args: { readonly [Spec in Args[number] as ArgName<Spec>]: ArgValue<Spec> };
};

/** Declares a command; types its `run` input from its options and arguments. */
export function defineCommand<
  const Options extends CliOptions = Record<never, CliOption>,
  const Args extends ReadonlyArray<string> = [],
>(command: CliCommandFields<Options, Args>): CliCommand {
  return command;
}

/** Where a command line leads. */
export type CliResolution =
  | { readonly kind: 'help'; readonly path: ReadonlyArray<string> }
  | {
      readonly kind: 'command';
      readonly path: ReadonlyArray<string>;
      readonly command: CliCommand;
      /** The arguments that aren't command names. */
      readonly rest: ReadonlyArray<string>;
    };

const HELP_FLAGS = new Set(['--help', '-h']);
/** Marks a value that starts with `-` while parseArgs runs, which would read it as an option. */
const DASH_VALUE = '\u0000dash:';

function restore(value: string): string {
  return value.startsWith(DASH_VALUE) ? value.slice(DASH_VALUE.length) : value;
}

/** Finds the command an argument list names, or the help page it asks for. */
export function resolveCliCommand(root: CliCommand, argv: ReadonlyArray<string>): CliResolution {
  const end = argv.includes('--') ? argv.indexOf('--') : argv.length;
  if (argv[0] === 'help') {
    return { kind: 'help', path: argv.slice(1, end) };
  }
  const helpIndex = argv.slice(0, end).findIndex((arg) => HELP_FLAGS.has(arg));
  if (helpIndex !== -1) {
    return { kind: 'help', path: knownHelpPrefix(root, argv.slice(0, helpIndex)) };
  }
  if (argv[0] !== undefined && !Object.hasOwn(root.subcommands ?? {}, argv[0])) {
    throw new Error(`cli: Unknown command '${argv[0]}'. Run \`void --help\` for usage.`);
  }

  let command = root;
  const path: Array<string> = [];
  const rest: Array<string> = [];
  let positional = false;
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (index >= end) {
      rest.push(arg);
    } else if (arg.startsWith('-') && arg !== '-') {
      const types = optionTypes(command, arg.split('=', 1)[0]);
      // No command below takes it, so report it before a following value reads as a command.
      // `--json` also picks the error format, so `void db --json` still asks for a command.
      if (arg.startsWith('--') && arg !== '--json' && types.size === 0) {
        throw new Error(`${path[0] ?? 'cli'}: Unknown option '${arg.split('=', 1)[0]}'.`);
      }
      rest.push(arg);
      // A name that is a switch somewhere is read as a switch.
      if (!arg.includes('=') && types.has('string') && !types.has('boolean') && index + 1 < end) {
        rest.push(argv[++index]);
      }
    } else if (!positional && command.subcommands) {
      const subcommand = Object.hasOwn(command.subcommands, arg)
        ? command.subcommands[arg]
        : undefined;
      if (subcommand) {
        command = subcommand;
        path.push(arg);
      } else if (arg === 'help') {
        // `void db help execute`
        return { kind: 'help', path: [...path, ...argv.slice(index + 1, end)] };
      } else if (command.removedSubcommands && Object.hasOwn(command.removedSubcommands, arg)) {
        throw new Error(`${path[0]}: ${command.removedSubcommands[arg]}`);
      } else if (command.run && command.args?.length) {
        rest.push(arg);
        positional = true;
      } else {
        throw new Error(`${path[0]}: Usage: ${groupUsage(path, command)}.`);
      }
    } else {
      rest.push(arg);
      positional = true;
    }
  }
  return { kind: 'command', path, command, rest };
}

/** The help page an argument list before `--help` names, stopping at the first option. */
function knownHelpPrefix(root: CliCommand, argv: ReadonlyArray<string>): Array<string> {
  let command: CliCommand | undefined = root;
  const path: Array<string> = [];
  for (const arg of argv) {
    if (arg.startsWith('-') || !command?.subcommands) {
      break;
    }
    const subcommand: CliCommand | undefined = Object.hasOwn(command.subcommands, arg)
      ? command.subcommands[arg]
      : undefined;
    path.push(arg);
    if (!subcommand) {
      break;
    }
    command = subcommand;
  }
  return path;
}

/** The command a help path names. */
export function findCliCommand(
  root: CliCommand,
  path: ReadonlyArray<string>,
): CliCommand | undefined {
  let command: CliCommand | undefined = root;
  for (const name of path) {
    command =
      command?.subcommands && Object.hasOwn(command.subcommands, name)
        ? command.subcommands[name]
        : undefined;
  }
  return command;
}

/**
 * The types an option has on a command or any command below it. Options usually follow the
 * command, but `void platform --connection prod user list` works too.
 */
function optionTypes(command: CliCommand, arg: string): Set<string> {
  const types = new Set<string>();
  const visit = (node: CliCommand) => {
    for (const [name, option] of Object.entries(node.options ?? {})) {
      if (arg === `--${name}` || (option.short && arg === `-${option.short}`)) {
        types.add(option.type);
      }
    }
    for (const child of Object.values(node.subcommands ?? {})) {
      visit(child);
    }
  };
  visit(command);
  return types;
}

/**
 * Parses the arguments that follow a command's names. Errors name the top-level command,
 * as in `db: Unknown option '--remote'.`
 */
export function parseCliInput(
  path: ReadonlyArray<string>,
  command: CliCommand,
  rest: ReadonlyArray<string>,
  context: { root: string; argv: ReadonlyArray<string> },
): CliInput {
  const prefix = path[0] ?? 'cli';
  const options = command.options ?? {};
  // `--json` picks the error format everywhere, so on a command without JSON output it is
  // reported only after the input's own mistakes, which a script needs to see first.
  const end = rest.includes('--') ? rest.indexOf('--') : rest.length;
  const strayJson = !options.json && rest.slice(0, end).includes('--json');
  const input = strayJson ? rest.filter((arg, index) => index >= end || arg !== '--json') : rest;
  let parsed: {
    values: Record<string, string | boolean | Array<string> | undefined>;
    positionals: Array<string>;
    tokens?: Array<{ kind: string; name?: string; value?: string }>;
  };
  try {
    parsed = parseArgs({
      args: markDashValues(input, command),
      options: Object.fromEntries(
        Object.entries(options).map(([name, option]) => [
          name,
          {
            type: option.type,
            ...(option.short ? { short: option.short } : {}),
            ...(option.multiple ? { multiple: true } : {}),
          },
        ]),
      ),
      allowPositionals: true,
      strict: true,
      tokens: true,
    }) as typeof parsed;
  } catch (error) {
    throw new Error(`${prefix}: ${parseErrorMessage(error, options, input)}`, { cause: error });
  }

  const tokens = (parsed.tokens ?? []).flatMap((token) =>
    token.kind === 'option' && token.name !== undefined
      ? [{ name: token.name, value: token.value === undefined ? undefined : restore(token.value) }]
      : [],
  );
  const seen = new Set<string>();
  for (const token of tokens) {
    if (seen.has(token.name) && options[token.name].once) {
      throw new Error(`${prefix}: --${token.name} can only be specified once.`);
    }
    seen.add(token.name);
  }
  for (const token of tokens) {
    const option = options[token.name];
    // Blank is a mistake too, such as a shell variable that holds a space. A command that trims it
    // would fall back to its default, such as the linked project.
    if (option.type === 'string' && token.value?.trim() === '' && !option.allowEmpty) {
      throw new Error(`${prefix}: --${token.name} requires a value.`);
    }
    if (option.choices && token.value !== undefined && !option.choices.includes(token.value)) {
      throw new Error(`${prefix}: --${token.name} must be ${listChoices(option.choices)}.`);
    }
  }

  const specs = command.args ?? [];
  const positionals = parsed.positionals.map(restore);
  const values = Object.fromEntries(
    Object.entries(parsed.values).map(([name, value]) => [
      name,
      typeof value === 'string'
        ? restore(value)
        : Array.isArray(value)
          ? value.map(restore)
          : value,
    ]),
  );
  const args: Record<string, string | Array<string> | undefined> = {};
  for (const [index, spec] of specs.entries()) {
    const name = spec.replaceAll(/^[<[]|(?:\.\.\.)?[>\]]$/g, '');
    const rest = spec.includes('...');
    const given = rest ? positionals.slice(index) : positionals.slice(index, index + 1);
    args[name] = rest ? given : given[0];
    if (spec.startsWith('<') && given.length === 0) {
      throw new Error(`${prefix}: Usage: ${commandUsage(path, command)[0]}.`);
    }
    if (given.some((value) => value.trim() === '') && !command.dashArgs?.includes(name)) {
      throw new Error(
        `${prefix}: ${spec.replace('...', '')} can't be empty. Usage: ${commandUsage(path, command)[0]}.`,
      );
    }
  }
  if (!specs.some((spec) => spec.includes('...')) && positionals.length > specs.length) {
    throw new Error(`${prefix}: Unexpected argument '${positionals[specs.length]}'.`);
  }
  if (strayJson) {
    throw new Error(`${prefix}: Unknown option '--json'.`);
  }
  return {
    root: context.root,
    argv: context.argv,
    path,
    values,
    args,
  };
}

/**
 * Marks the arguments parseArgs would read as options but that are values: negative numbers,
 * and text starting with `-` where the command takes free text (`dashValue`, `dashArgs`).
 */
function markDashValues(args: ReadonlyArray<string>, command: CliCommand): Array<string> {
  const options = command.options ?? {};
  const specs = (command.args ?? []).map((spec) => ({
    name: spec.replaceAll(/^[<[]|(?:\.\.\.)?[>\]]$/g, ''),
    rest: spec.includes('...'),
  }));
  const marked: Array<string> = [];
  let positional = 0;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--') {
      marked.push(...args.slice(index));
      break;
    }
    const option = arg.includes('=') ? undefined : optionNamed(options, arg);
    if (option?.type === 'string') {
      marked.push(arg);
      const value = args[index + 1];
      if (value !== undefined && value !== '--') {
        // A refused dash value stays as it is, for parseArgs to report as missing.
        const mark = value.startsWith('-') && (option.dashValue || /^-\d/.test(value));
        marked.push(mark ? `${DASH_VALUE}${value}` : value);
        index++;
      }
    } else if (arg.startsWith('-') && arg !== '-') {
      const last = specs.at(-1);
      const spec = specs[positional] ?? (last?.rest ? last : undefined);
      const freeText = spec !== undefined && command.dashArgs?.includes(spec.name) === true;
      if (/^-\d/.test(arg) || (freeText && !option && !arg.startsWith('--'))) {
        marked.push(`${DASH_VALUE}${arg}`);
        positional++;
      } else {
        marked.push(arg);
      }
    } else {
      marked.push(arg);
      positional++;
    }
  }
  return marked;
}

/** The option a `--name` or `-n` argument names. */
function optionNamed(options: CliOptions, arg: string): CliOption | undefined {
  if (arg.startsWith('--')) {
    return Object.hasOwn(options, arg.slice(2)) ? options[arg.slice(2)] : undefined;
  }
  return Object.values(options).find(
    (option) => option.short !== undefined && arg === `-${option.short}`,
  );
}

function parseErrorMessage(
  error: unknown,
  options: CliOptions,
  args: ReadonlyArray<string>,
): string {
  const code = (error as { code?: unknown }).code;
  const message = error instanceof Error ? error.message : String(error);
  if (code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION') {
    const token = /'([^']+)'/.exec(message)?.[1] ?? '';
    // A single-dash word is more likely a value than a mistyped option.
    return token.startsWith('--')
      ? `Unknown option '${token}'.`
      : `Unknown option '${token}'. To pass an argument that starts with '-', put it after --.`;
  }
  if (code === 'ERR_PARSE_ARGS_INVALID_OPTION_VALUE') {
    // "Option '-o, --output <value>' argument missing", or "... argument is ambiguous" when
    // the next argument starts with a dash.
    const name = /--([\w-]+)/.exec(message)?.[1] ?? '';
    if (options[name]?.type === 'boolean') {
      return `--${name} does not take a value.`;
    }
    // A following option, as in `--output --force`, means the value is missing; any other
    // dash word was probably meant as the value.
    const dashWord = args.some(
      (arg, index) =>
        optionNamed(options, arg) === options[name] &&
        args[index + 1]?.startsWith('-') === true &&
        !args[index + 1].startsWith('--') &&
        optionNamed(options, args[index + 1]) === undefined,
    );
    return dashWord
      ? `--${name} requires a value; write one that starts with '-' as --${name}=<value>.`
      : `--${name} requires a value.`;
  }
  return `${message}.`;
}

/** `a`, `a or b`, `a, b, or c`. */
export function listChoices(choices: ReadonlyArray<string>): string {
  return new Intl.ListFormat('en', { type: 'disjunction' }).format(choices);
}

/** Commands with more options than this show `[options]` in their synopsis. */
const INLINE_OPTIONS = 3;

/** A command's synopsis after its names: its arguments, then its options or `[options]`. */
function synopsis(command: CliCommand): string {
  const options = visibleOptions(command);
  return [
    ...(command.args ?? []),
    ...(options.length > INLINE_OPTIONS
      ? ['[options]']
      : options.map(([name, option]) => `[${optionLabel(name, { ...option, short: undefined })}]`)),
  ]
    .map((part) => ` ${part}`)
    .join('');
}

/** The usage lines a help page shows. */
export function commandUsage(path: ReadonlyArray<string>, command: CliCommand): Array<string> {
  if (command.usage) {
    return [...command.usage];
  }
  const name = ['void', ...path].join(' ');
  if (!command.subcommands) {
    return [`${name}${synopsis(command)}`];
  }
  return [
    ...(command.run ? [`${name}${synopsis(command)}`] : []),
    `${name} ${command.run ? '[command]' : '<command>'}`,
  ];
}

function groupUsage(path: ReadonlyArray<string>, command: CliCommand): string {
  return `${['void', ...path].join(' ')} <${Object.keys(command.subcommands ?? {}).join('|')}>`;
}

/** How a command appears in its parent's command list: its name and arguments. */
export function commandLabel(name: string, command: CliCommand): string {
  if (command.subcommands) {
    return `${name} ${command.run ? '[command]' : '<command>'}`;
  }
  return [name, ...(command.args ?? [])].join(' ');
}

/** The usage error for a group run without one of its subcommands. */
export function missingSubcommandError(path: ReadonlyArray<string>, command: CliCommand): Error {
  return new Error(`${path[0]}: Usage: ${groupUsage(path, command)}.`);
}

/** An option as help shows it: `--output <file>, -o`. */
export function visibleOptions(command: CliCommand): Array<[name: string, option: CliOption]> {
  return Object.entries(command.options ?? {}).filter(([, option]) => !option.hidden);
}

/**
 * The options a help page lists: a command's own, and for a group also those every one of its
 * commands takes the same way, such as `--platform` on each `void auth` command.
 */
export function helpOptions(command: CliCommand): Array<[name: string, option: CliOption]> {
  const own = visibleOptions(command);
  const children = Object.values(command.subcommands ?? {}).map(helpOptions);
  const [first = [], ...rest] = children;
  const shared = first.filter(
    ([name, option]) =>
      !own.some(([ownName]) => ownName === name) &&
      rest.every((options) =>
        options.some(
          ([otherName, other]) =>
            otherName === name &&
            optionLabel(otherName, other) === optionLabel(name, option) &&
            other.description === option.description,
        ),
      ),
  );
  return [...own, ...shared];
}

export function optionLabel(name: string, option: CliOption): string {
  const value =
    option.type === 'string'
      ? ` ${option.value ?? (option.choices ? `<${option.choices.join('|')}>` : '<value>')}`
      : '';
  return `--${name}${value}${option.short ? `, -${option.short}` : ''}`;
}
