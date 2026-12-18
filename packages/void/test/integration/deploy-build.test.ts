import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { buildOrExit, DeployBuildError, runDeployBuild } from '../../src/cli/deploy-build.ts';
import type { CliLogger } from '../../src/cli/log-file.ts';
import { captureOutput } from '../helpers/cli-command.ts';

let dir: string;
let output: ReturnType<typeof captureOutput>;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'void-deploy-build-'));
  output = captureOutput();
});

afterEach(async () => {
  output.restore();
  await rm(dir, { recursive: true, force: true });
});

function logger(
  verbose = false,
): CliLogger & { records: Array<[string, Record<string, unknown> | undefined]> } {
  const records: Array<[string, Record<string, unknown> | undefined]> = [];
  return {
    path: join(dir, 'deploy.jsonl'),
    verbose,
    records,
    info: (msg, fields) => records.push([msg, fields]),
    warn: (msg, fields) => records.push([msg, fields]),
    error: (msg, _err, fields) => records.push([msg, fields]),
    debug: vi.fn(),
    close: async () => {},
  };
}

/** A shell command that runs `source` with this Node, quoted for sh and cmd alike. */
async function nodeCommand(source: string): Promise<string> {
  const script = join(dir, 'build.mjs');
  await writeFile(script, source);
  return `"${process.execPath}" "${script}"`;
}

it('shows one summary line and saves the build output next to the deploy log', async () => {
  const cliLog = logger();
  await runDeployBuild({
    command: await nodeCommand(
      [
        "console.log('note: You are running `vp build` as a Vite+ built-in command.');",
        'for (let i = 0; i < 200; i++) console.log(`dist/assets/chunk-${i}.js  1.00 kB`);',
        "console.error('computing gzip size...');",
      ].join('\n'),
    ),
    label: 'vp build',
    cwd: dir,
    env: process.env,
    cliLog,
  });

  const shown = stripVTControlCharacters(output.output());
  expect(shown).toMatch(/Built in \d/);
  expect(shown).not.toContain('chunk-0.js');
  expect(shown).not.toContain('Vite+ built-in command');
  const saved = await readFile(join(dir, 'deploy.build.log'), 'utf8');
  if (process.platform !== 'win32') {
    expect((await stat(join(dir, 'deploy.build.log'))).mode & 0o077).toBe(0);
  }
  expect(saved).toContain('Vite+ built-in command');
  expect(saved).toContain('chunk-199.js');
  expect(saved).toContain('computing gzip size...');
  expect(cliLog.records.map(([msg]) => msg)).toEqual(['build_start', 'build_end']);
});

it("says how long the project's build usually takes", async () => {
  await runDeployBuild({
    command: await nodeCommand(''),
    label: 'vp build',
    cwd: dir,
    env: process.env,
    usualMs: 12_400,
  });

  expect(stripVTControlCharacters(output.output())).toContain('Building (vp build) · usually 12s');
});

it('prints the output of a failed build and exits with its code', async () => {
  const cliLog = logger();
  const run = runDeployBuild({
    command: await nodeCommand(
      [
        "console.log('transforming...');",
        'console.error(\'[vite]: Rollup failed to resolve import "missing" from "pages/index.tsx".\');',
        'process.exit(3);',
      ].join('\n'),
    ),
    label: 'vp build',
    cwd: dir,
    env: process.env,
    cliLog,
  });

  await expect(run).rejects.toBeInstanceOf(DeployBuildError);
  await expect(run).rejects.toMatchObject({ status: 3 });
  const shown = stripVTControlCharacters(output.output());
  expect(shown).toContain('Build failed (vp build)');
  expect(shown).toContain('transforming...');
  expect(shown).toContain('Rollup failed to resolve import "missing"');
  expect(shown).toContain(join(dir, 'deploy.build.log'));
  expect(cliLog.records.map(([msg]) => msg)).toEqual(['build_start', 'build_failed']);
});

it('with --debug, runs the build in the open and keeps its exit code', async () => {
  const cliLog = logger(true);
  await runDeployBuild({
    command: await nodeCommand(''),
    label: 'vp build',
    cwd: dir,
    env: process.env,
    cliLog,
  });
  expect(stripVTControlCharacters(output.output())).toMatch(/Building \(vp build\)[\s\S]*Built in/);
  expect(cliLog.records.map(([msg]) => msg)).toEqual(['build_start', 'build_end']);

  const failure = runDeployBuild({
    command: await nodeCommand('process.exit(4);'),
    label: 'vp build',
    cwd: dir,
    env: process.env,
    cliLog: logger(true),
  });
  await expect(failure).rejects.toThrow(DeployBuildError);
  await expect(failure).rejects.toMatchObject({ status: 4 });
});

describe('buildOrExit', () => {
  const exit = (code: number): never => {
    throw new Error(`exit ${code}`);
  };

  it("exits with a failed build's code without repeating its output", async () => {
    await expect(
      buildOrExit(() => Promise.reject(new DeployBuildError('vp build', 3)), exit),
    ).rejects.toThrow('exit 3');
    expect(stripVTControlCharacters(output.output())).not.toContain('build failed —');
  });

  it('says why when the build could not run at all', async () => {
    await expect(
      buildOrExit(() => Promise.reject(new Error('spawn sh ENOENT')), exit),
    ).rejects.toThrow('exit 1');
    expect(stripVTControlCharacters(output.errors())).toContain(
      'deploy: build failed — spawn sh ENOENT',
    );
  });
});
