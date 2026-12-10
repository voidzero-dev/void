import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const home = vi.hoisted(() => ({ dir: '' }));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return { ...actual, homedir: () => home.dir };
});

const { DeployProgress, withDeployEstimate } = await import('../../src/cli/deploy-progress.ts');
const { DEPLOY_RUNS_KEPT, deployTimingsPath, readDeployHistory, recordDeployRun, usualDuration } =
  await import('../../src/cli/deploy-timings.ts');

/** A clock the test moves by hand. */
function clock() {
  let now = 1_000_000;
  return {
    now: () => now,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

const history = [
  { at: 1, phases: { build: 10_000, check: 1000, package: 1000, upload: 4000, platform: 20_000 } },
  { at: 2, phases: { build: 12_000, check: 1000, package: 1000, upload: 4000, platform: 24_000 } },
  { at: 3, phases: { build: 50_000, check: 1000, package: 1000, upload: 4000, platform: 22_000 } },
];
const phases = ['build', 'check', 'package', 'upload', 'platform'] as const;

describe('DeployProgress', () => {
  it('estimates the time left and the share done from the usual phase durations', () => {
    const time = clock();
    const progress = new DeployProgress(phases, history, time.now);

    progress.start('build');
    time.advance(6000);

    // Usual: build 12s (the median ignores the 50s run), then 1 + 1 + 4 + 22 seconds.
    expect(progress.estimate()).toEqual({
      elapsedMs: 6000,
      remainingMs: 34_000,
      upload: undefined,
    });
    expect(progress.suffix()).toBe(' · 15% · about 34s left');
  });

  it('says a phase is taking longer than usual instead of counting below zero', () => {
    const time = clock();
    const progress = new DeployProgress(phases, history, time.now);

    progress.start('build');
    time.advance(13_000);

    expect(progress.suffix()).toBe(' · taking longer than usual');
  });

  it('estimates only the upload, from its bytes, without history', () => {
    const time = clock();
    const progress = new DeployProgress(phases, [], time.now);

    progress.start('upload');
    progress.startUploadBatch(4 * 1024 * 1024);
    time.advance(2000);
    progress.uploaded(1024 * 1024);

    // 1 MB in 2 seconds leaves 3 MB, about 6 seconds.
    expect(progress.suffix()).toBe(' · 1.0 MB of 4.0 MB · about 6s left');
  });

  it('shows nothing between phases', () => {
    const time = clock();
    const progress = new DeployProgress(phases, history, time.now);
    progress.start('platform');
    time.advance(1000);
    progress.end();

    expect(progress.suffix()).toBe('');
  });

  it('shows nothing before it can estimate', () => {
    const progress = new DeployProgress(phases, [], clock().now);
    progress.start('build');

    expect(progress.suffix()).toBe('');
  });

  it('records each phase and the speed across upload batches', () => {
    const time = clock();
    const progress = new DeployProgress(phases, [], time.now);

    progress.start('build');
    time.advance(3000);
    progress.start('upload');
    progress.startUploadBatch(500_000);
    time.advance(500);
    progress.uploaded(500_000);
    progress.startUploadBatch(1_500_000);
    time.advance(1500);
    progress.uploaded(1_500_000);
    progress.start('platform');
    time.advance(5000);

    expect(progress.run()).toEqual({
      at: time.now(),
      phases: { build: 3000, upload: 2000, platform: 5000 },
      uploadBytesPerSecond: 1_000_000,
    });
  });
});

describe('deploy timing history', () => {
  beforeEach(() => {
    home.dir = mkdtempSync(join(tmpdir(), 'void-deploy-timings-'));
  });

  afterEach(() => {
    rmSync(home.dir, { recursive: true, force: true });
  });

  it('keeps the newest runs of each project in ~/.void', () => {
    for (let at = 1; at <= DEPLOY_RUNS_KEPT + 2; at++) {
      recordDeployRun('https://api.test#proj_1', { at, phases: { build: at * 1000 } });
    }
    recordDeployRun('https://api.test#proj_2', { at: 100, phases: { build: 1 } });

    expect(deployTimingsPath()).toBe(join(home.dir, '.void', 'deploy-timings.json'));
    const runs = readDeployHistory('https://api.test#proj_1');
    expect(runs.map((run) => run.at)).toEqual([3, 4, 5, 6, 7]);
    expect(usualDuration(runs, 'build')).toBe(5000);
    expect(readDeployHistory('https://api.test#proj_2')).toHaveLength(1);
  });

  it('reads a damaged file as no history and replaces it', () => {
    recordDeployRun('p', { at: 1, phases: {} });
    writeFileSync(deployTimingsPath(), '{not json');

    expect(readDeployHistory('p')).toEqual([]);
    recordDeployRun('p', { at: 2, phases: { build: 1 } });
    expect(JSON.parse(readFileSync(deployTimingsPath(), 'utf8'))).toMatchObject({
      version: 1,
      projects: { p: { runs: [{ at: 2 }] } },
    });
  });

  it('saves a project deploy under its platform and leaves out a skipped build', () => {
    const first = DeployProgress.forProject('https://api.test', 'proj_1', { build: false });
    for (const phase of ['check', 'package', 'upload', 'platform'] as const) {
      first.start(phase);
    }
    first.save();

    const runs = readDeployHistory('https://api.test#proj_1');
    expect(runs).toHaveLength(1);
    expect(Object.keys(runs[0].phases)).toEqual(['check', 'package', 'upload', 'platform']);
    expect(readDeployHistory('https://other.test#proj_1')).toEqual([]);

    // Without a build phase, a history that never built still gives an estimate.
    const second = DeployProgress.forProject('https://api.test', 'proj_1', { build: false });
    second.start('check');
    expect(second.estimate().remainingMs).toBeDefined();
  });
});

describe('withDeployEstimate', () => {
  function fakeSpinner() {
    return {
      start: vi.fn(),
      stop: vi.fn(),
      message: vi.fn(),
      cancel: vi.fn(),
      error: vi.fn(),
      clear: vi.fn(),
      pause: vi.fn(),
      resume: vi.fn(),
      isCancelled: false,
    };
  }

  it('adds the estimate to messages without their trailing dots', () => {
    const time = clock();
    const progress = new DeployProgress(phases, history, time.now);
    progress.start('build');
    time.advance(6000);
    const spinner = fakeSpinner();

    const s = withDeployEstimate(spinner, progress, true);
    s.start('Checking for changes...');
    s.stop('Checked for changes');

    expect(spinner.start).toHaveBeenCalledWith('Checking for changes · 15% · about 34s left');
    expect(spinner.stop).toHaveBeenCalledWith('Checked for changes');
  });

  it('leaves a spinner that prints each message as a line alone', () => {
    const spinner = fakeSpinner();
    const progress = new DeployProgress(phases, history);

    expect(withDeployEstimate(spinner, progress, false)).toBe(spinner);
  });
});
