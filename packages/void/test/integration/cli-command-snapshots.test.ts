import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { availableParallelism, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, expect, it } from 'vite-plus/test';
import { findCliCommand } from '../../src/cli/cli-command.ts';
import type { CliCommand } from '../../src/cli/cli-command.ts';
import { voidCommand } from '../../src/cli/commands.ts';

// Every help page and the error each command prints for bad input, from the built CLI.
// A change to the snapshots is a change users see, so each one needs a reason.

const cli = fileURLToPath(new URL('../../dist/cli/cli.mjs', import.meta.url));
const home = await mkdtemp(join(tmpdir(), 'void-cli-snapshots-'));
afterAll(async () => {
  await rm(home, { recursive: true, force: true });
});

type CliRun = { argv: Array<string>; status: number | null; stdout: string; stderr: string };

function runCli(argv: Array<string>): Promise<CliRun> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [cli, ...argv],
      {
        cwd: home,
        encoding: 'utf8',
        timeout: 60_000,
        env: {
          PATH: process.env.PATH,
          HOME: home,
          USERPROFILE: home,
          // Request Unicode prompt symbols on Windows as well as Unix.
          TERM: 'xterm-256color',
          NO_COLOR: '1',
          CI: '1',
          VOID_PLATFORM_REGISTRY_DIR: join(home, 'registry'),
          // Anything that gets past parsing fails fast instead of reaching a real service.
          VOID_API_URL: 'http://127.0.0.1:9',
        },
      },
      (error, stdout, stderr) => {
        resolve({
          argv,
          status: error ? (typeof error.code === 'number' ? error.code : null) : 0,
          stdout,
          stderr,
        });
      },
    );
  });
}

async function runAll(argvs: Array<Array<string>>): Promise<Array<CliRun>> {
  const results: Array<CliRun> = Array.from({ length: argvs.length });
  let next = 0;
  const workers = Array.from(
    { length: Math.max(2, Math.min(6, availableParallelism() / 2)) },
    async () => {
      while (next < argvs.length) {
        const index = next++;
        results[index] = await runCli(argvs[index]);
      }
    },
  );
  await Promise.all(workers);
  return results;
}

function render(results: Array<CliRun>): string {
  return results
    .map(({ argv, status, stdout, stderr }) =>
      [
        `=== void ${argv.join(' ')} (exit ${status})`,
        ...(stdout ? ['--- stdout', normalize(stdout)] : []),
        ...(stderr ? ['--- stderr', normalize(stderr)] : []),
      ].join('\n'),
    )
    .join('\n\n')
    .concat('\n');
}

function normalize(output: string): string {
  return (
    output
      .replaceAll(home, '<home>')
      .replaceAll(/v\d+\.\d+\.\d+(?:-[\w.]+)?/g, 'v<version>')
      // The global help opens with a randomly chosen banner.
      .replace(/^[\s\S]*?(?=^╭)/m, (banner) =>
        banner.includes('v<version>') ? '<banner>\n' : banner,
      )
      .trimEnd()
  );
}

/** Every command's path below the root, depth first, in table order. */
function commandPaths(command: CliCommand, path: Array<string> = []): Array<Array<string>> {
  return Object.entries(command.subcommands ?? {}).flatMap(([name, child]) => [
    [...path, name],
    ...commandPaths(child, [...path, name]),
  ]);
}

const helpPaths = commandPaths(voidCommand).filter(([name]) => name !== 'help');
const leafPaths = helpPaths.filter((path) => !findCliCommand(voidCommand, path)?.subcommands);
const groupNames = Object.entries(voidCommand.subcommands ?? {})
  .filter(([, command]) => command.subcommands)
  .map(([name]) => name);

/** Inputs each parser refuses for its own reasons: missing values, bad choices, repeats. */
const specificErrors: Array<Array<string>> = [
  ['deploy', '--dir'],
  ['deploy', '--platform', 'nope'],
  ['deploy', '--project', 'a', '--project', 'b'],
  ['deploy', 'extra'],
  ['deploy', '--preview', 'pr-1'],
  ['deploy', '--json'],
  ['connect', '--platform', 'nope'],
  ['connect', 'a', 'b'],
  ['auth', 'login', '--platform'],
  ['auth', 'login', '--platform', 'void', '--platform', 'void'],
  ['account', 'link', 'Bad!'],
  ['account', 'logout', '--nope'],
  ['account', 'whoami', 'extra'],
  ['build', 'logs', '-o'],
  ['build', 'logs', 'a', 'b'],
  ['secret', 'put'],
  ['secret', 'put', 'NAME='],
  ['secret', 'list', '--yes'],
  ['secret', 'list', '--project', 'a', '--project', 'b'],
  ['flags', 'set'],
  ['flags', 'set', 'key'],
  ['flags', 'set', 'key', 'value', 'extra'],
  ['flags', 'set', 'bad key!', 'value'],
  ['flags', 'set', 'key', '{nope'],
  ['domain', 'add'],
  ['domain', 'add', '--project'],
  ['domain', 'add', 'x.com', '--verbose'],
  ['domain', 'add', 'a.com', 'b.com'],
  ['env', 'check', 'extra'],
  ['env', 'types', 'extra'],
  ['info', 'extra'],
  ['info', 'extra', '--json'],
  ['prepare', 'extra'],
  ['migrate', 'extra'],
  ['init', '--framework', 'nope'],
  ['init', '--deploy', 'nope'],
  ['platform', 'install', '--app-access', 'nope'],
  ['platform', 'install', '--dedicated-zone', '--no-dedicated-zone'],
  ['platform', 'upgrade', '--outbound', 'maybe'],
  ['platform', 'rollback'],
  ['platform', 'domain', 'set'],
  ['platform', 'domain', 'set', 'example.com', '--plan', '--yes'],
  ['platform', 'discover', 'extra'],
  ['platform', 'use', 'a', 'b'],
  ['platform', 'status', '--plan'],
  ['platform', 'user', 'list', '--limit', '0', '--json'],
  ['email', 'usage', '--project', 'a', '--project', 'b'],
  ['platform', 'user', 'show', '--json'],
  ['platform', 'config', 'plans', 'set', '--json'],
  ['platform', 'config', 'auth', 'show', '--json'],
  ['platform', 'config', 'auth', 'protection', 'disable', '--file', 'f'],
  ['platform', 'security', 'model', '--default'],
  ['project', 'status', 'a', 'b'],
  ['project', 'team', 'invite', '--json'],
  ['project', 'token', 'create', '--expires-in', '0', '--json'],
  ['project', 'security', 'list', '--state', 'bad', '--json'],
  ['project', 'zero-trust', 'bypass', '--json'],
  ['project', 'zero-trust', 'bypass', '--reason', 'a', '--reason', 'b'],
  ['platform', 'user', 'list', '--limit', '1', '--limit', '2', '--json'],
  ['project', 'logs', '--level', 'loud'],
  ['project', 'analytics', '--range', '1y'],
  ['project', 'analytics', '--report', 'visitors'],
  ['project', 'reports', 'create', 'a'],
  ['project', 'reports', 'show', 'a b', '--json'],
  ['project', 'analytics', 'people', '--json'],
  ['project', 'analytics', 'people', 'on', '--range', '30d'],
  ['platform', 'people', 'erase'],
  ['db', 'execute'],
  ['db', 'restore'],
  ['db', 'export', '--table'],
  ['email', 'domain', 'add'],
  ['email', 'logs', '--limit', 'x'],
  ['gen', 'model'],
  ['gen', 'route', 'x', '--methods'],
  ['github', 'connect', '--executor', 'nope'],
];

let helpRuns: Array<CliRun> = [];
let errorRuns: Array<CliRun> = [];
beforeAll(async () => {
  helpRuns = await runAll([['--help'], ...helpPaths.map((path) => ['help', ...path])]);
  errorRuns = await runAll([
    ...groupNames.flatMap((name) => [
      [name, '--json'],
      [name, 'bogus-command'],
      [name, 'bogus-command', '--json'],
    ]),
    // Text and JSON errors share a message, so nested commands run only with --json.
    ...leafPaths.flatMap((path) => [
      ...(path.length === 1 ? [[...path, '--bogus-option']] : []),
      [...path, '--bogus-option', '--json'],
    ]),
    ...specificErrors.flatMap((argv) =>
      argv.includes('--json') ? [argv] : [argv, [...argv, '--json']],
    ),
  ]);
}, 900_000);

it('prints every help page', async () => {
  await expect(render(helpRuns)).toMatchFileSnapshot('./__snapshots__/cli-help.txt');
});

it('prints the same errors for bad input', async () => {
  await expect(render(errorRuns)).toMatchFileSnapshot('./__snapshots__/cli-errors.txt');
});
