import { EventEmitter } from 'node:events';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { toSlash } from 'pathslash';
import { describe, expect, it, onTestFinished, vi } from 'vite-plus/test';
import {
  DeployProgress,
  fitSpinnerLine,
  withDeployEstimate,
  withDeployStep,
} from '../../src/cli/deploy-progress.ts';
import {
  ESTIMATE_RUNS,
  deployTimingsPath,
  readDeployHistory,
  recordDeployRun,
  usualDuration,
} from '../../src/cli/deploy-timings.ts';
import { isolateVoidHome, voidHomeDirectory } from '../helpers/temp-void-home.ts';

vi.mock('../../src/cli/void-home.ts', () => import('../helpers/temp-void-home.ts'));
isolateVoidHome();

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

    expect(progress.suffix()).toBe(' · taking longer than usual · 13s so far');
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

  it('shows the time so far before it can estimate', () => {
    const time = clock();
    const progress = new DeployProgress(phases, [], time.now);
    progress.start('build');
    time.advance(4000);
    progress.start('check');
    time.advance(3000);

    expect(progress.suffix()).toBe(' · 7s so far');
  });

  it('numbers the running phase among the phases this deploy runs', () => {
    const progress = new DeployProgress(['check', 'package', 'upload', 'platform'], []);
    expect(progress.step()).toBe('');

    progress.start('upload');
    expect(progress.step()).toBe('3/4');

    progress.end();
    expect(progress.step()).toBe('');
  });

  it('times the whole deploy, waits included, and each phase it ran', () => {
    const time = clock();
    const progress = new DeployProgress(phases, [], time.now);
    progress.start('check');
    time.advance(2000);
    // Waiting out another deploy belongs to no phase.
    progress.end();
    time.advance(5000);
    progress.start('platform');
    time.advance(3000);

    expect(progress.timing()).toEqual({
      totalMs: 10_000,
      phases: [
        { phase: 'check', ms: 2000 },
        { phase: 'platform', ms: 3000 },
      ],
    });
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
  it('keeps the newest runs of each project in ~/.void', async () => {
    for (let at = 1; at <= ESTIMATE_RUNS + 2; at++) {
      recordDeployRun('https://api.test#proj_1', { at, phases: { build: at * 1000 } });
    }
    recordDeployRun('https://api.test#proj_2', { at: 100, phases: { build: 1 } });

    expect(deployTimingsPath()).toBe(
      toSlash(join(await voidHomeDirectory(), 'deploy-timings.json')),
    );
    const runs = readDeployHistory('https://api.test#proj_1');
    expect(runs.map((run) => run.at)).toEqual([3, 4, 5, 6, 7]);
    expect(usualDuration(runs, 'build')).toBe(5000);
    expect(readDeployHistory('https://api.test#proj_2')).toHaveLength(1);
  });

  it('reads a damaged file as no history and replaces it', async () => {
    recordDeployRun('p', { at: 1, phases: {} });
    await writeFile(deployTimingsPath(), '{not json');

    expect(readDeployHistory('p')).toEqual([]);
    recordDeployRun('p', { at: 2, phases: { build: 1 } });
    expect(JSON.parse(await readFile(deployTimingsPath(), 'utf8'))).toMatchObject({
      version: 1,
      projects: { p: { runs: [{ at: 2 }] } },
    });
  });

  it('saves a project deploy under its platform and leaves out a skipped build', () => {
    const time = clock();
    const now = vi.spyOn(Date, 'now').mockImplementation(time.now);
    onTestFinished(() => now.mockRestore());
    const first = DeployProgress.forProject('https://api.test', 'proj_1', { build: false });
    for (const phase of ['check', 'package', 'upload', 'platform'] as const) {
      first.start(phase);
      time.advance(1000);
    }
    first.save();

    const runs = readDeployHistory('https://api.test#proj_1');
    expect(runs).toHaveLength(1);
    expect(Object.keys(runs[0].phases)).toEqual(['check', 'package', 'upload', 'platform']);
    expect(readDeployHistory('https://other.test#proj_1')).toEqual([]);

    // Without a build phase, a history that never built still gives an estimate.
    const second = DeployProgress.forProject('https://api.test', 'proj_1', { build: false });
    second.start('check');
    time.advance(250);
    expect(second.estimate().remainingMs).toBe(3750);
  });
});

describe('withDeployEstimate', () => {
  it('adds the estimate to messages without their trailing dots', () => {
    const time = clock();
    const progress = new DeployProgress(phases, history, time.now);
    progress.start('build');
    time.advance(6000);
    const spinner = fakeSpinner();

    const s = withDeployEstimate(spinner, progress, true);
    s.start('Checking for changes...');
    s.stop('Checked for changes');

    expect(stripVTControlCharacters(spinner.start.mock.calls[0][0])).toBe(
      '1/5 Checking for changes · 15% · about 34s left',
    );
    expect(spinner.stop).toHaveBeenCalledWith('Checked for changes');
  });

  it('adds only the step to a spinner that prints each message as a line', () => {
    const time = clock();
    const progress = new DeployProgress(phases, history, time.now);
    progress.start('upload');
    time.advance(1000);
    const spinner = fakeSpinner();

    withDeployEstimate(spinner, progress, false).start('Uploading 3 assets to R2...');

    expect(stripVTControlCharacters(spinner.start.mock.calls[0][0])).toBe(
      '4/5 Uploading 3 assets to R2',
    );
  });

  it('fits the line to the terminal as it is now, so a resized terminal never wraps it', () => {
    const time = clock();
    const progress = new DeployProgress(phases, history, time.now);
    progress.start('platform');
    time.advance(1000);
    let columns = 120;
    const spinner = fakeSpinner();
    const s = withDeployEstimate(spinner, progress, true, () => columns);

    s.start('Uploading the Worker to Cloudflare (1315 modules)...');
    columns = 60;
    s.message(undefined);

    const lines = spinner.message.mock.calls.map(([line]) => stripVTControlCharacters(line));
    expect(stripVTControlCharacters(spinner.start.mock.calls[0][0])).toBe(
      '5/5 Uploading the Worker to Cloudflare (1315 modules) · 3% · about 39s left',
    );
    expect(lines).toEqual(['5/5 Uploading the Worker to Clo… · 3% · about 39s left']);
  });
});

describe('fitSpinnerLine', () => {
  it('refits the line as soon as the terminal narrows, and stops listening once done', () => {
    const progress = new DeployProgress(phases, history, clock().now);
    progress.start('platform');
    let columns = 120;
    const terminal = new EventEmitter();
    const spinner = fakeSpinner();
    const s = withDeployEstimate(spinner, progress, true, () => columns, terminal);

    s.start('Uploading the Worker to Cloudflare (1315 modules)...');
    columns = 40;
    terminal.emit('resize');
    s.clear();

    expect(stripVTControlCharacters(spinner.message.mock.calls[0][0])).toBe(
      '5/5 Uploading the Worker to Cloud…',
    );
    expect(terminal.listenerCount('resize')).toBe(0);
  });

  it('drops trailing dots from step lines, as from spinner messages', () => {
    const progress = new DeployProgress(['build', 'prepare', 'publish'], []);
    progress.start('prepare');

    expect(stripVTControlCharacters(withDeployStep(progress, 'Preparing deployment...'))).toBe(
      '2/3 Preparing deployment',
    );
  });
  it('drops the estimate before the message gets too short to read', () => {
    const line = fitSpinnerLine('4/4', 'Uploading the Worker to Cloudflare', ' · 1 min so far', 34);

    expect(stripVTControlCharacters(line)).toBe('4/4 Uploading the Worker to…');
  });
});
