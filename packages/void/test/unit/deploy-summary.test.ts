import { stripVTControlCharacters } from 'node:util';
import { describe, expect, it, vi } from 'vite-plus/test';
import {
  formatDeploySummary,
  formatSummaryDuration,
  printDeployContext,
} from '../../src/cli/deploy-summary.ts';
import { pc } from '../../src/cli/output.ts';

/** The summary as text: CI turns colors on, and the counts are bold. */
function summary(details: Parameters<typeof formatDeploySummary>[0]): string {
  return stripVTControlCharacters(formatDeploySummary(details));
}

describe('deployment summaries', () => {
  it('renders project context without allowing names to inject terminal controls', () => {
    const chunks: Array<string> = [];
    const write = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      chunks.push(String(chunk));
      return true;
    });
    try {
      printDeployContext('blog\nforged', 'Orange\rCloud\u001b[2J');
    } finally {
      write.mockRestore();
    }
    expect(stripVTControlCharacters(chunks.join(''))).toBe('blog forged → Orange Cloud [2J\n');
  });

  it('lists every way in for other apps, WebSockets first', () => {
    const entry = (app: string, method: string, path: string) => ({ app, method, path, file: '' });
    expect(
      summary({
        workerName: 'user-workshop',
        workers: 61,
        assets: 212,
        unchangedAssets: 198,
        calledBy: [
          entry('front-door', 'WebSocket', '/computers/[computer]'),
          entry('front-door', 'POST', '/api/github'),
          entry('reports', 'GET', '/api/jobs'),
        ],
        timing: { totalMs: 38_000, phases: [] },
      }),
    ).toBe(`Worker     user-workshop · 61 modules
Assets     212 files (198 unchanged, 14 uploaded)
Called by  front-door
             WebSocket  /computers/[computer]
             POST       /api/github
           reports
             GET        /api/jobs
Took       38s`);
    // As on the approved page, for the usual one app.
    expect(summary({ workers: 1, calledBy: [entry('front-door', 'POST', '/api/github')] }))
      .toBe(`Worker     1 module
Called by  front-door
           POST  /api/github`);
    expect(summary({ workers: 1, calledBy: [] })).toBe('Worker  1 module');
  });

  it('lists 180,000 ways in, as 100 apps on 300 routes of six methods have', () => {
    const calledBy = Array.from({ length: 180_000 }, (_, index) => ({
      app: `app-${Math.floor(index / 1800)}`,
      method: index % 2 ? 'GET' : 'DELETE',
      path: `/api/${index % 1800}`,
      file: '',
    }));
    const lines = summary({ workers: 1, calledBy }).split('\n');
    // The Worker, then every app and every way in.
    expect(lines).toHaveLength(1 + 100 + 180_000);
    expect(lines.slice(1, 4)).toEqual([
      'Called by  app-0',
      '             DELETE  /api/0',
      '             GET     /api/1',
    ]);
  });

  it.each([1, 5])('uses correct nouns for %i deployed resources', (count) => {
    const suffix = count === 1 ? '' : 's';
    expect(
      summary({
        workers: count,
        assets: count,
        migrations: count,
        cronJobs: count,
        queues: count,
        prerenderedPages: count,
        revalidate: Object.fromEntries(Array.from({ length: count }, (_, i) => [`/page-${i}`, 60])),
        ssr: true,
      }),
    ).toBe(
      [
        `Worker      ${count} module${suffix}`,
        `Assets      ${count} file${suffix}`,
        `Migrations  ${count} applied`,
        `Cron jobs   ${count} scheduled`,
        `Queues      ${count} configured`,
        `Pages       ${count} prerendered`,
        `Rendering   SSR · ISR on ${count} path rule${suffix}`,
      ].join('\n'),
    );
  });

  it('names the size of a sandbox whose code picks none', () => {
    expect(summary({ assets: 1, sandbox: { images: [], instanceType: 'basic' } })).toBe(
      'Assets   1 file\nSandbox  basic unless the code picks a size',
    );
    const own = { vcpu: 0.5, memoryMib: 8192, diskMb: 10_500 };
    expect(summary({ sandbox: { images: [], instanceType: own } })).toBe(
      'Sandbox  0.5 vCPU, 8 GiB, 10500 MB unless the code picks a size',
    );
    // As in the deploy box, with the app's images on the first line.
    expect(summary({ sandbox: { images: ['python', 'browser'], instanceType: 'basic' } })).toBe(
      'Sandbox  default, python, browser\n         basic unless the code picks a size',
    );
  });

  it('includes unchanged asset counts and omits unused features', () => {
    expect(summary({ workers: 1, assets: 5, unchangedAssets: 4, migrations: 0 })).toBe(
      'Worker  1 module\nAssets  5 files (4 unchanged, 1 uploaded)',
    );
    expect(summary({ typeLabel: 'Static', assets: 0 })).toBe('Type    Static\nAssets  0 files');
  });

  it('keeps unknown native counts absent and distinguishes verified D1 state from new migrations', () => {
    expect(summary({ workerName: 'blog', migrations: 1, d1MigrationsCurrent: true })).toBe(
      'Worker      blog\nMigrations  1 applied · D1 up to date',
    );
    expect(summary({ workerName: 'site', typeLabel: 'SPA' })).toBe('Type    SPA\nWorker  site');
  });

  it('includes the rendering configuration for framework deployments', () => {
    expect(summary({ workers: 1, assets: 1, revalidate: 60, framework: 'Astro' })).toBe(
      'Framework  Astro\nWorker     1 module\nAssets     1 file\nRendering  ISR every 60s',
    );
  });

  it('says how long the deploy took and which step took longest', () => {
    const timing = {
      totalMs: 187_400,
      phases: [
        { phase: 'build' as const, ms: 6070 },
        { phase: 'upload' as const, ms: 13_600 },
        { phase: 'platform' as const, ms: 158_800 },
      ],
    };

    expect(summary({ workers: 1315, timing })).toBe(
      'Worker  1315 modules\nTook    3m 7s\nSteps   build 6.1s · upload 14s · platform 2m 39s',
    );
    // The slowest step stands out.
    expect(formatDeploySummary({ timing })).toContain(pc.yellow('2m 39s'));
  });

  it('formats short and long durations', () => {
    expect([215, 2449, 48_000, 59_400, 59_960, 60_000, 187_400].map(formatSummaryDuration)).toEqual(
      ['215ms', '2.4s', '48s', '59s', '1m 0s', '1m 0s', '3m 7s'],
    );
  });
});
