import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test';
import { DeployBuildError, runDeployBuild } from '../../src/cli/deploy-build.ts';
import type { CliLogger } from '../../src/cli/log-file.ts';
import { captureOutput } from '../helpers/cli-command.ts';
import { isolateVoidHome } from '../helpers/temp-void-home.ts';

vi.mock('../../src/cli/void-home.ts', () => import('../helpers/temp-void-home.ts'));
isolateVoidHome();

let dir: string;
let output: ReturnType<typeof captureOutput>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'void-deploy-build-'));
  output = captureOutput();
});

afterEach(() => {
  output.restore();
  rmSync(dir, { recursive: true, force: true });
});

function logger(): CliLogger & { records: Array<[string, Record<string, unknown> | undefined]> } {
  const records: Array<[string, Record<string, unknown> | undefined]> = [];
  return {
    path: join(dir, 'deploy.jsonl'),
    records,
    info: (msg, fields) => records.push([msg, fields]),
    warn: (msg, fields) => records.push([msg, fields]),
    error: (msg, _err, fields) => records.push([msg, fields]),
    debug: vi.fn(),
    close: async () => {},
  };
}

/** A shell command that runs `source` with this Node, quoted for sh and cmd alike. */
function nodeCommand(source: string): string {
  const script = join(dir, 'build.mjs');
  writeFileSync(script, source);
  return `"${process.execPath}" "${script}"`;
}

it('shows one summary line and saves the build output next to the deploy log', async () => {
  const cliLog = logger();
  await runDeployBuild({
    command: nodeCommand(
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
  const saved = readFileSync(join(dir, 'deploy.build.log'), 'utf8');
  expect(saved).toContain('Vite+ built-in command');
  expect(saved).toContain('chunk-199.js');
  expect(saved).toContain('computing gzip size...');
  expect(cliLog.records.map(([msg]) => msg)).toEqual(['build_start', 'build_end']);
});

it("says how long the project's build usually takes", async () => {
  await runDeployBuild({
    command: nodeCommand(''),
    label: 'vp build',
    cwd: dir,
    env: process.env,
    usualMs: 12_400,
  });

  expect(stripVTControlCharacters(output.output())).toContain('Building (vp build) · usually 12s');
});

it('saves the build time under a history key and shows it next time', async () => {
  const build = () =>
    runDeployBuild({
      command: nodeCommand(''),
      label: 'vp build',
      cwd: dir,
      env: process.env,
      history: 'build:/app',
    });

  await build();
  expect(stripVTControlCharacters(output.output())).not.toContain('usually');
  await build();
  expect(stripVTControlCharacters(output.output())).toMatch(/Building \(vp build\) · usually \d+s/);
});

it('prints the output of a failed build and exits with its code', async () => {
  const cliLog = logger();
  const run = runDeployBuild({
    command: nodeCommand(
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
