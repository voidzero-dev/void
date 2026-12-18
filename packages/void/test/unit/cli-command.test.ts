import { describe, expect, it } from 'vite-plus/test';
import { defineCommand, helpOptions, resolveCliCommand } from '../../src/cli/cli-command.ts';
import { menuChoiceArgs, parseCliArgs, subcommandMenu } from '../../src/cli/cli-run.ts';

const tool = defineCommand({
  description: 'A test tool',
  subcommands: {
    copy: defineCommand({
      description: 'Copy files',
      args: ['<from>', '[to]'],
      options: {
        mode: { type: 'string', choices: ['fast', 'safe'], description: 'Copy mode' },
        output: { type: 'string', short: 'o', value: '<file>', description: 'Write a log' },
        force: { type: 'boolean', short: 'f', prompt: true, description: 'Overwrite' },
        tag: { type: 'string', multiple: true, description: 'Tag the copy' },
        note: { type: 'string', allowEmpty: true, description: 'A note' },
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

  it('refuses a repeated option unless it is repeatable', () => {
    expect(() => parse('copy', 'a', '--mode', 'slow', '--mode', 'fast')).toThrow(
      'copy: --mode can only be specified once.',
    );
    expect(parse('copy', 'a', '--tag', 'x', '--tag', 'y').values.tag).toEqual(['x', 'y']);
  });

  it('accepts an empty value only where the option allows it', () => {
    expect(parse('copy', 'a', '--note', '').values.note).toBe('');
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
