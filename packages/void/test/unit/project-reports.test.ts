import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import type { ProjectArgs } from '../../src/cli/project-args.ts';
import { runProjectCommand } from '../../src/cli/project-cmd.ts';
import { resultTable } from '../../src/cli/project-reports.ts';
import type {
  ReportListBody,
  ReportRunBody,
  ReportSummary,
} from '../../src/cli/reports-api-types.ts';
import { parseProjectArgs } from '../helpers/cli-args.ts';
import { captureOutput, linkedProject } from '../helpers/cli-command.ts';
import { withPlatformDiscovery } from '../helpers/platform-discovery.ts';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

function summary(overrides: Partial<ReportSummary> = {}): ReportSummary {
  return {
    id: 'crp_1',
    name: 'agent-files',
    state: 'active',
    pausedReason: null,
    tier: '1h',
    window: '7d',
    rowCap: 10_000,
    currentRevisionId: 'crv_1',
    approvedRevisionId: 'crv_1',
    nextRunAt: null,
    consecutiveFailures: 0,
    createdAt: '2026-12-14T09:00:00.000Z',
    updatedAt: '2026-12-14T09:00:00.000Z',
    lastRun: null,
    ...overrides,
  };
}

function list(reports: Array<ReportSummary> = [summary()]): ReportListBody {
  return {
    reports,
    usage: {
      plan: 'free',
      reports: 2,
      tiers: ['1h', '1d'],
      runsPerDay: 48,
      previewsPerHour: 10,
      previewsLeft: 9,
      submitsPerHour: 5,
      submitsLeft: 5,
    },
  };
}

function runBody(overrides: Partial<ReportRunBody> = {}): ReportRunBody {
  return {
    report: { id: 'crp_1', name: 'agent-files' },
    run: {
      id: 'crr_1',
      kind: 'preview',
      status: 'ok',
      window: { from: '2026-12-14T09:00:00.000Z', to: '2026-12-14T10:00:00.000Z' },
      startedAt: '2026-12-14T10:00:00.000Z',
      finishedAt: '2026-12-14T10:00:01.000Z',
      rows: 2,
      bytes: 80,
      elapsedMs: 900,
      truncated: false,
      estimated: true,
      sensitive: true,
      error: null,
    },
    columns: [
      { name: 'path', type: 'string' },
      { name: 'hits', type: 'number' },
    ],
    rows: [
      ['/docs', 1200],
      ['/\u001b[2Jevil\u0007', 3],
    ],
    ...overrides,
  };
}

type Route = (url: URL, init: RequestInit | undefined) => Response | undefined;

function platform(route: Route) {
  const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input));
    return route(url, init) ?? Response.json({ error: 'unexpected' }, { status: 500 });
  });
  vi.stubGlobal('fetch', withPlatformDiscovery(fetchMock));
  return fetchMock;
}

async function run(root: string, argv: Array<string>): Promise<string> {
  const args: ProjectArgs = parseProjectArgs(['reports', ...argv]);
  const captured = captureOutput();
  try {
    await runProjectCommand(root, args);
  } finally {
    captured.restore();
  }
  return captured.output();
}

describe('void project reports arguments', () => {
  it('parses no action as the list', () => {
    expect(parseProjectArgs(['reports'])).toEqual({
      subcommand: 'reports',
      action: '',
      projectSlug: '',
      json: false,
    });
  });

  it.each([
    [
      'reports create agent-files --file q.sql --tier 1d --window 30d',
      { action: 'create', name: 'agent-files', file: 'q.sql', tier: '1d', window: '30d' },
    ],
    [
      'reports export a --format json --out a.json',
      { action: 'export', format: 'json', out: 'a.json', run: null },
    ],
    ['reports delete a --yes --project shop', { action: 'delete', yes: true, projectSlug: 'shop' }],
  ])('parses %s', (line, expected) => {
    expect(parseProjectArgs(line.split(' '))).toMatchObject(expected);
  });

  it.each([
    [['reports', 'nope'], 'Usage: void project reports'],
    [['reports', 'show'], 'Usage: void project reports show <name> [--project <name>] [--json].'],
    [['reports', 'create'], 'Usage: void project reports create <name> --file <query.sql>'],
    [['reports', 'show', '-x'], "Unknown option '-x'"],
    [['reports', 'show', 'a b'], 'is not a report name'],
    [['reports', 'create', 'a'], 'needs --file'],
    [['reports', 'check'], 'reports check needs --file'],
    [
      'reports create a --file q.sql --tier 2h'.split(' '),
      '--tier must be 5m, 15m, 30m, 1h, or 1d.',
    ],
    ['reports preview a --window 1w'.split(' '), '--window'],
    ['reports preview a --tier 1h'.split(' '), "Unknown option '--tier'"],
    ['reports show a --project x --project y'.split(' '), '--project can only be specified once'],
    [['reports', 'edit', 'a'], 'needs --file, --tier'],
    ['reports export a --format xlsx'.split(' '), '--format must be csv or json'],
  ])('refuses %j before any request', (argv, message) => {
    expect(() => parseProjectArgs(argv)).toThrow(message);
  });
});

describe('void project reports', () => {
  it('lists reports with their state, last result and the plan limits', async () => {
    const root = await linkedProject({ slug: 'shop' });
    platform((url) =>
      url.pathname === '/projects/project_1/reports'
        ? Response.json(
            list([
              summary(),
              summary({
                id: 'crp_2',
                name: 'errors\u001b[31m',
                state: 'paused',
                pausedReason: 'over_cap',
                tier: '1d',
                window: '30d',
              }),
            ]),
          )
        : undefined,
    );
    const output = await run(root, []);
    expect(output).not.toContain('\u001b');
    const lines = output.split('\n').map((line) => line.trimEnd());
    expect(lines).toEqual(
      expect.arrayContaining([
        'Report       State                          Every / window  Last result  Next run',
        'agent-files  active                         1h / 7d         -            -',
        'errors       paused (over the plan limits)  1d / 30d        -            -',
      ]),
    );
    expect(lines).toContain(
      'Plan free: 2 reports at 1h, 1d · 48 runs a day · previews left 9/10 this hour · submits left 5/5',
    );
  });

  it('points an empty list to creating one and to the built-in reports', async () => {
    const root = await linkedProject({ slug: 'shop' });
    platform((url) =>
      url.pathname === '/projects/project_1/reports' ? Response.json(list([])) : undefined,
    );
    const lines = (await run(root, [])).split('\n').map((line) => line.trimEnd());
    expect(lines).toEqual(
      expect.arrayContaining([
        'No custom reports in shop.',
        'Create one: void project reports create <name> --file query.sql',
        'Built-in reports: void project analytics --report <name>',
      ]),
    );
  });

  it('shows no limit when the platform administrator set none', async () => {
    const root = await linkedProject({ slug: 'shop' });
    platform((url) =>
      url.pathname === '/projects/project_1/reports'
        ? Response.json({
            reports: [summary()],
            usage: {
              plan: 'free',
              reports: 0,
              tiers: ['5m', '15m', '30m', '1h', '1d'],
              runsPerDay: 0,
              previewsPerHour: 0,
              previewsLeft: null,
              submitsPerHour: 0,
              submitsLeft: null,
            },
          } satisfies ReportListBody)
        : undefined,
    );
    const lines = (await run(root, [])).split('\n').map((line) => line.trimEnd());
    expect(lines).toContain(
      'Plan free: no report limit at 5m, 15m, 30m, 1h, 1d · no limit on runs a day · previews no limit this hour · submits no limit',
    );
  });

  it('creates a report from a .sql file and prints every compile error with its position', async () => {
    const root = await linkedProject({ slug: 'shop' });
    writeFileSync(join(root, 'q.sql'), 'SELECT path,\n  count( AS hits FROM requests');
    const sent: Array<unknown> = [];
    platform((url, init) => {
      if (url.pathname === '/projects/project_1/reports' && init?.method === 'POST') {
        sent.push(JSON.parse(String(init.body)));
        return Response.json(
          {
            error: 'invalid_report_sql',
            message: '2:9: expected an expression',
            errors: [
              { message: 'expected an expression', offset: 20, line: 2, column: 9 },
              { message: 'unknown\u001b[2J column', offset: 30, line: 2, column: 19 },
            ],
          },
          { status: 422 },
        );
      }
      return undefined;
    });
    const failure = await run(root, 'create agent-files --file q.sql --tier 1d'.split(' ')).catch(
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toBe(
      [
        'project: The report SQL does not compile:',
        'q.sql:2:9: expected an expression',
        'q.sql:2:19: unknown column',
      ].join('\n'),
    );
    expect(sent).toEqual([
      { name: 'agent-files', sql: 'SELECT path,\n  count( AS hits FROM requests', tier: '1d' },
    ]);
  });

  it('check exits 1 for SQL that does not compile, with --json too', async () => {
    const root = await linkedProject({ slug: 'shop' });
    writeFileSync(join(root, 'q.sql'), 'SELECT path,\n  count( AS hits FROM requests');
    const refused = {
      ok: false,
      errors: [{ message: 'expected an expression', offset: 20, line: 2, column: 9 }],
    };
    let answer: unknown = refused;
    platform((url, init) =>
      url.pathname === '/projects/project_1/reports/check' && init?.method === 'POST'
        ? Response.json(answer)
        : undefined,
    );
    expect(JSON.parse(await run(root, ['check', '--file', 'q.sql', '--json']))).toEqual(refused);
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    const output = await run(root, ['check', '--file', 'q.sql']);
    expect(output).toContain('q.sql:2:9: expected an expression');
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    answer = { ok: true, columns: [], sensitiveColumns: [], estimated: false };
    expect(JSON.parse(await run(root, ['check', '--file', 'q.sql', '--json']))).toEqual(answer);
    expect(process.exitCode).toBeUndefined();
  });

  it('previews by name and cleans every cell', async () => {
    const root = await linkedProject({ slug: 'shop' });
    const fetchMock = platform((url, init) => {
      if (url.pathname === '/projects/project_1/reports') {
        return Response.json(list());
      }
      if (url.pathname === '/projects/project_1/reports/crp_1/preview' && init?.method === 'POST') {
        return Response.json(runBody());
      }
      return undefined;
    });
    const output = stripVTControlCharacters(
      await run(root, ['preview', 'agent-files', '--window', '6h']),
    );
    expect(output).not.toContain('\u0007');
    expect(output).toContain('path     hits\n/docs   1,200\n/evil       3');
    expect(output).toContain('Numbers are estimates');
    const previewCall = fetchMock.mock.calls.find(([input]) => String(input).endsWith('/preview'));
    expect(JSON.parse(String(previewCall?.[1]?.body))).toEqual({ window: '6h' });
  });

  it('says when the platform served a recent preview again', async () => {
    const root = await linkedProject({ slug: 'shop' });
    platform((url) =>
      url.pathname === '/projects/project_1/reports'
        ? Response.json(list())
        : Response.json(runBody({ reused: true })),
    );
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.parse('2026-12-14T10:03:30.000Z'));
    try {
      const output = await run(root, ['preview', 'agent-files']);
      expect(output).toContain(
        'Reused the preview made 3m ago: no new read, not counted toward the hourly limit.',
      );
      expect(output).not.toContain('counts toward the hourly limit');
    } finally {
      vi.useRealTimers();
    }
  });

  it('names a missing report and an older platform', async () => {
    const root = await linkedProject({ slug: 'shop' });
    platform((url) =>
      url.pathname === '/projects/project_1/reports' ? Response.json(list([])) : undefined,
    );
    await expect(run(root, ['submit', 'nope'])).rejects.toThrow('No report named nope');

    platform(() => new Response('Not Found', { status: 404 }));
    await expect(run(root, ['list'])).rejects.toThrow(
      'This Void platform does not support custom reports yet',
    );
  });

  it('shows the platform message for a refused submit', async () => {
    const root = await linkedProject({ slug: 'shop' });
    platform((url) => {
      if (url.pathname === '/projects/project_1/reports') {
        return Response.json(list());
      }
      if (url.pathname.endsWith('/submit')) {
        return Response.json(
          { error: 'submit_limit', message: 'The project owner can submit 5 reports per hour.' },
          { status: 429 },
        );
      }
      return undefined;
    });
    await expect(run(root, ['submit', 'agent-files'])).rejects.toThrow(
      'project: The project owner can submit 5 reports per hour.',
    );
  });

  it('refuses delete without --yes and sends nothing', async () => {
    const root = await linkedProject({ slug: 'shop' });
    const fetchMock = platform((url) =>
      url.pathname === '/projects/project_1/reports' ? Response.json(list()) : undefined,
    );
    await expect(run(root, ['delete', 'agent-files'])).rejects.toThrow('Add --yes');
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false);
  });

  it('exports the latest result to a file as the platform sent it', async () => {
    const root = await linkedProject({ slug: 'shop' });
    const csv = "path,hits\r\n'=cmd,3\r\n";
    const fetchMock = platform((url) => {
      if (url.pathname === '/projects/project_1/reports') {
        return Response.json(list());
      }
      if (url.pathname === '/projects/project_1/reports/crp_1/runs/latest') {
        return new Response(csv, { headers: { 'Content-Type': 'text/csv; charset=utf-8' } });
      }
      return undefined;
    });
    const output = await run(root, ['export', 'agent-files', '--out', 'out.csv']);
    expect(output.trim()).toBe('Wrote out.csv.');
    expect(readFileSync(join(root, 'out.csv'), 'utf8')).toBe(csv);
    const exportCall = fetchMock.mock.calls.find(([input]) =>
      String(input).includes('/runs/latest'),
    );
    expect(new URL(String(exportCall?.[0])).searchParams.get('format')).toBe('csv');
  });

  it('refuses a direct Cloudflare project before any request', async () => {
    const root = await linkedProject({ slug: 'shop' });
    writeFileSync(
      join(root, '.void', 'project.json'),
      JSON.stringify({ platform: 'cloudflare', projectId: 'project_1', slug: 'shop' }),
    );
    const fetchMock = platform(() => undefined);
    await expect(run(root, ['list'])).rejects.toThrow(
      'Custom reports are available only for projects hosted on a Void platform',
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('result table', () => {
  it('cuts long cells, right-aligns numbers and says how many rows it left out', () => {
    const lines = resultTable(
      [
        { name: 'user_agent', type: 'string' },
        { name: 'hits', type: 'number' },
      ],
      [
        ['x'.repeat(80), 10],
        ['short', 2],
        ['third', 1],
      ],
      2,
    );
    expect(lines[0]).toBe(`user_agent${' '.repeat(38)}  hits`);
    expect(lines[1]).toBe(`${'x'.repeat(47)}…    10`);
    expect(lines[2]).toBe(`short${' '.repeat(43)}     2`);
    expect(lines.at(-1)).toBe('… 1 more rows. Use `export` for all of them.');
  });
});
