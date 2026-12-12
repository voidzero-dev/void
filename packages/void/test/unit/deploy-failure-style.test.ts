import { stripVTControlCharacters } from 'node:util';
import { createColors } from 'picocolors';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

const pc = createColors(true);

const FAILURE = [
  'The database connection closed during a transaction, so it was rolled back',
  'Caused by: Connection terminated unexpectedly',
  'Deployment: dpl_1',
  'Detailed log: /tmp/deploy.jsonl',
  'Next: run `void project status` to see what the platform recorded, then `void deploy` to try again.',
].join('\n');

/** Load the deploy modules with picocolors on or off, as a terminal or a plain log would. */
async function load(color: boolean) {
  vi.resetModules();
  vi.doMock('picocolors', () => {
    const colors = createColors(color);
    return { default: colors, ...colors, createColors };
  });
  const [errors, summary] = await Promise.all([
    import('../../src/cli/deploy-errors.ts'),
    import('../../src/cli/deploy-summary.ts'),
  ]);
  return { ...errors, ...summary };
}

afterEach(() => {
  vi.doUnmock('picocolors');
  vi.resetModules();
});

describe('deploy failure styling', () => {
  it('colors the message, dims the labels, and shows commands and the next step in blue', async () => {
    const { styleDeployFailure } = await load(true);
    const lines = styleDeployFailure(FAILURE).split('\n');

    expect(lines[0]).toBe(pc.red(FAILURE.split('\n')[0]));
    expect(lines[1]).toBe(`${pc.dim('Caused by:')} Connection terminated unexpectedly`);
    expect(lines[2]).toBe(`${pc.dim('Deployment:')} dpl_1`);
    expect(lines[3]).toBe(`${pc.dim('Detailed log:')} /tmp/deploy.jsonl`);
    expect(lines[4]).toBe(
      `${pc.blue('→')} Run ${pc.blue('void project status')} to see what the platform recorded, then ${pc.blue('void deploy')} to try again.`,
    );
  });

  it('keeps the backticks around commands without color', async () => {
    const { styleDeployFailure } = await load(false);

    expect(styleDeployFailure(FAILURE)).toBe(
      FAILURE.replace('Next: run `void project status`', '→ Run `void project status`'),
    );
  });

  it('keeps a command in the first line blue inside the red message', async () => {
    const { styleDeployFailure } = await load(true);
    const [first] = styleDeployFailure('Run `void login` first.').split('\n');

    expect(stripVTControlCharacters(first)).toBe('Run void login first.');
    // Red opens the line, and resumes after the blue command closes.
    expect(first.startsWith('\u001b[31m')).toBe(true);
    expect(first).toContain('\u001b[34mvoid login\u001b[31m');
  });
});

describe('deploy failure styling with a log summary', () => {
  it('leaves the log summary after the message as it is', async () => {
    const { styleDeployFailure } = await load(true);
    const summary = [
      '',
      pc.bold('Last 2 of 9 entries'),
      '       0.0s  info   deploy_start  cwd=/app',
      '       0.1s  error  deploy_end    ok=false err=Error: run `void login` first',
    ].join('\n');

    const styled = styleDeployFailure(`Run \`void login\` first.\n${summary}`);

    expect(styled).toBe(`${pc.red(`Run ${pc.blue('void login')} first.`)}\n${summary}`);
  });
});

describe('deploy summary styling', () => {
  it('shows labels dim, counts in bold and the unchanged breakdown dim', async () => {
    const { formatDeploySummary } = await load(true);

    expect(formatDeploySummary({ workers: 1, assets: 5, unchangedAssets: 4 })).toBe(
      `${pc.dim('Worker')}  ${pc.bold('1')} module\n` +
        `${pc.dim('Assets')}  ${pc.bold('5')} files${pc.dim(' (4 unchanged, 1 uploaded)')}`,
    );
  });
});
