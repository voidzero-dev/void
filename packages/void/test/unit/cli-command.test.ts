import { describe, expect, it } from 'vite-plus/test';
import { defineCommand, helpOptions, resolveCliCommand } from '../../src/cli/cli-command.ts';
import { menuChoiceArgs, parseCliArgs, subcommandMenu } from '../../src/cli/cli-run.ts';
import { voidCommand } from '../../src/cli/commands.ts';

const tool = defineCommand({
  description: 'A test tool',
  subcommands: {
    copy: defineCommand({
      description: 'Copy files',
      args: ['<from>', '[to]'],
      dashArgs: ['to'],
      options: {
        mode: { type: 'string', choices: ['fast', 'safe'], description: 'Copy mode' },
        output: { type: 'string', short: 'o', value: '<file>', description: 'Write a log' },
        force: { type: 'boolean', short: 'f', prompt: true, description: 'Overwrite' },
        tag: { type: 'string', multiple: true, description: 'Tag the copy' },
        note: { type: 'string', allowEmpty: true, description: 'A note' },
        target: { type: 'string', once: true, description: 'Where to copy' },
        message: { type: 'string', dashValue: true, description: 'Free text' },
      },
      run: async () => {},
    }),
    group: defineCommand({
      description: 'A nested group',
      subcommands: {
        add: defineCommand({
          description: 'Add names',
          args: ['<name>', '[more...]'],
          options: { connection: { type: 'string', description: 'Connection' } },
          run: async () => {},
        }),
      },
    }),
  },
});

const parse = (...argv: Array<string>) => parseCliArgs(tool, argv);

describe('parseCliArgs', () => {
  it('reads positionals, long and short options, and --name=value', () => {
    expect(parse('copy', 'a', 'b', '--mode=fast', '-o', 'log.txt', '-f')).toMatchObject({
      path: ['copy'],
      args: { from: 'a', to: 'b' },
      values: { mode: 'fast', output: 'log.txt', force: true },
    });
  });

  it('keeps negative numbers as values', () => {
    expect(parse('copy', '-2.7', '--note', '-1')).toMatchObject({
      args: { from: '-2.7' },
      values: { note: '-1' },
    });
  });

  it('names the top-level command in each parse error', () => {
    expect(() => parse('copy')).toThrow('copy: Usage: void copy <from> [to] [options].');
    expect(() => parse('copy', 'a', 'b', 'c')).toThrow("copy: Unexpected argument 'c'.");
    expect(() => parse('copy', 'a', '--nope')).toThrow("copy: Unknown option '--nope'.");
    expect(() => parse('copy', 'a', '--output')).toThrow('copy: --output requires a value.');
    expect(() => parse('copy', 'a', '-o')).toThrow('copy: --output requires a value.');
    expect(() => parse('copy', 'a', '--output', '--force')).toThrow(
      'copy: --output requires a value.',
    );
    expect(() => parse('copy', 'a', '--output=')).toThrow('copy: --output requires a value.');
    expect(() => parse('copy', 'a', '--force=yes')).toThrow('copy: --force does not take a value.');
    expect(() => parse('copy', 'a', '--mode', 'slow')).toThrow(
      'copy: --mode must be fast or safe.',
    );
  });

  it('reports --json on a command without JSON output after the input’s own mistakes', () => {
    expect(() => parse('copy', 'a', '--mode', 'slow', '--json')).toThrow(
      'copy: --mode must be fast or safe.',
    );
    expect(() => parse('copy', '--json')).toThrow('copy: Usage: void copy <from> [to] [options].');
    expect(() => parse('copy', 'a', '--json')).toThrow("copy: Unknown option '--json'.");
    expect(parse('copy', 'a', '--', '--json').args).toEqual({ from: 'a', to: '--json' });
  });

  it('keeps the last of a repeated option unless it is repeatable or once', () => {
    expect(parse('copy', 'a', '--mode', 'safe', '--mode', 'fast').values.mode).toBe('fast');
    expect(parse('copy', 'a', '-f', '--force').values.force).toBe(true);
    expect(parse('copy', 'a', '--tag', 'x', '--tag', 'y').values.tag).toEqual(['x', 'y']);
    expect(() => parse('copy', 'a', '--target', 'x', '--target', 'y')).toThrow(
      'copy: --target can only be specified once.',
    );
  });

  it('takes a value that starts with a dash only where the table allows it', () => {
    expect(parse('copy', 'a', '--message', '-scanner down').values.message).toBe('-scanner down');
    expect(parse('copy', 'a', '-off').args).toEqual({ from: 'a', to: '-off' });
    expect(parse('copy', 'a', '--message=-x', '--output=-y').values).toMatchObject({
      message: '-x',
      output: '-y',
    });
    expect(() => parse('copy', 'a', '--output', '-y')).toThrow(
      "copy: --output requires a value; write one that starts with '-' as --output=<value>.",
    );
    expect(() => parse('copy', '-x')).toThrow(
      "copy: Unknown option '-x'. To pass an argument that starts with '-', put it after --.",
    );
    expect(parse('copy', '--', '-x').args).toEqual({ from: '-x', to: undefined });
  });

  // A shell variable that holds only spaces, such as `--project="$PROJECT"`.
  it.each([
    ['db', 'restore', '--timestamp=2026-10-16T09:30:00Z', '--project= '],
    ['db', 'restore', '--timestamp=2026-10-16T09:30:00Z', '--platform', ' '],
    ['project', 'durable-objects', 'delete', 'Room', '--project= '],
    ['project', 'team', 'remove', 'ada', '--project= '],
    ['domain', 'delete', 'example.com', '--project= '],
    ['secret', 'delete', 'KEY', '--project= '],
    ['project', 'security', 'scan', '--project=\t'],
    ['deploy', '--project= '],
  ])('rejects a blank option value in void %s', (...argv) => {
    expect(() => parseCliArgs(voidCommand, argv)).toThrow(/--(project|platform) requires a value/);
  });

  it('accepts an empty value only where the option allows it', () => {
    expect(parse('copy', 'a', '--note', '').values.note).toBe('');
  });

  it.each([
    ['project', 'token', 'revoke', ''],
    ['platform', 'config', 'auth', 'disable', ''],
    ['secret', 'sync', '', '--yes'],
    ['project', 'delete', '', '--force'],
    ['project', 'delete', ' ', '--force'],
    ['project', 'security', 'resolve', 'F-1', '', '--reason', 'fixed'],
  ])('rejects an empty argument in void %s', (...argv) => {
    expect(() => parseCliArgs(voidCommand, argv)).toThrow(/can't be empty\. Usage: void/);
  });

  it('keeps an empty string as a valid flag value', () => {
    expect(parseCliArgs(voidCommand, ['flags', 'set', 'label', '']).args.value).toBe('');
  });

  it('collects the rest of the positionals and finds options before subcommand names', () => {
    expect(parse('group', '--connection', 'prod', 'add', 'a', 'b', 'c')).toMatchObject({
      path: ['group', 'add'],
      args: { name: 'a', more: ['b', 'c'] },
      values: { connection: 'prod' },
    });
  });

  it('asks for a subcommand of a group', () => {
    expect(() => parse('group')).toThrow('group: Usage: void group <add>.');
    expect(() => parse('group', 'remove')).toThrow('group: Usage: void group <add>.');
    expect(() => parse('nope')).toThrow("cli: Unknown command 'nope'.");
  });

  it('reports an unknown option before its value can read as a subcommand name', () => {
    expect(() => parse('group', '--since', '1d')).toThrow("group: Unknown option '--since'.");
    expect(() => parse('group', '--json')).toThrow('group: Usage: void group <add>.');
    expect(() => parse('group', '--since=1d', 'add', 'a')).toThrow(
      "group: Unknown option '--since'.",
    );
  });
});

describe('resolveCliCommand', () => {
  it.each([
    [['help'], []],
    [['--help'], []],
    [['-h'], []],
    [['help', 'copy'], ['copy']],
    [['copy', '--help'], ['copy']],
    [['copy', 'a', '--output', 'x', '-h'], ['copy']],
    [
      ['group', 'help', 'add'],
      ['group', 'add'],
    ],
    [
      ['group', 'add', '--help'],
      ['group', 'add'],
    ],
    [
      ['group', 'missing', '--help'],
      ['group', 'missing'],
    ],
  ])('resolves %j to the help page %j', (argv, path) => {
    expect(resolveCliCommand(tool, argv)).toEqual({ kind: 'help', path });
  });

  it('leaves arguments after -- alone', () => {
    expect(resolveCliCommand(tool, ['copy', '--', '--help'])).toMatchObject({
      kind: 'command',
      rest: ['--', '--help'],
    });
  });
});

describe('help options', () => {
  it('lists on a group page the options every one of its commands takes', () => {
    expect(helpOptions(tool.subcommands?.group ?? tool).map(([name]) => name)).toEqual([
      'connection',
    ]);
    // `copy` and `group add` share nothing, so the root lists no options.
    expect(helpOptions(tool)).toEqual([]);
  });
});

describe('the interactive menu', () => {
  it('lists subcommands with their arguments, prompted options and nested hints', () => {
    expect(subcommandMenu(tool)).toEqual([
      {
        name: 'copy',
        description: 'Copy files',
        arg: '<from> [to]',
        flags: [{ name: '--force', description: 'Overwrite' }],
      },
      { name: 'group', description: 'A nested group', hint: 'add' },
    ]);
  });

  it('hints every command of a nested group', () => {
    const project = subcommandMenu(voidCommand.subcommands?.project ?? voidCommand);
    expect(project.find((entry) => entry.name === 'security')?.hint).toBe(
      Object.keys(voidCommand.subcommands?.project.subcommands?.security.subcommands ?? {}).join(
        ' | ',
      ),
    );
    expect(project.find((entry) => entry.name === 'security')?.hint).toMatch(
      /severity.*scans \| scan \| check/,
    );
  });

  it('splits one typed line across the positionals', () => {
    const copy = tool.subcommands?.copy;
    const add = tool.subcommands?.group.subcommands?.add;
    expect(copy && menuChoiceArgs({ subcommand: 'copy', arg: ' a   b  c ' }, copy)).toEqual([
      'copy',
      'a',
      'b  c',
    ]);
    expect(
      add && menuChoiceArgs({ subcommand: 'add', arg: 'a b c', flags: { '-x': true } }, add),
    ).toEqual(['add', 'a', 'b', 'c', '-x']);
  });
});
