import { stripVTControlCharacters } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import type { RequestEntry } from '../../src/cli/client.ts';
import { runProjectCommand } from '../../src/cli/project-cmd.ts';
import { requestLine } from '../../src/cli/requests.ts';
import { displayWidth } from '../../src/cli/text-width.ts';
import { captureOutput, linkedProject } from '../helpers/cli-command.ts';
import { withPlatformDiscovery } from '../helpers/platform-discovery.ts';

const CHROME =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function entry(overrides: Partial<RequestEntry> = {}): RequestEntry {
  return {
    timestamp: '2026-12-11 17:01:14',
    type: 'static',
    method: 'GET',
    status: '200',
    bytes: 512,
    durationMs: 11,
    host: 'oxc.rs',
    path: '/docs/guide',
    userAgent: CHROME,
    ...overrides,
  };
}

/** The local time the CLI prints for `2026-12-11 17:01:14` UTC. */
const TIME = new Date('2026-12-11T17:01:14Z').toLocaleTimeString('en-GB', { hour12: false });

function line(value: RequestEntry, columns = 200): string {
  return stripVTControlCharacters(requestLine(value, columns));
}

describe('requestLine', () => {
  it('prints host and path, then the user agent', () => {
    expect(line(entry())).toBe(`${TIME} GET  200 static   11ms  oxc.rs/docs/guide  ${CHROME}`);
  });

  it('cuts the user agent to the terminal width', () => {
    const text = line(entry(), 80);
    expect(displayWidth(text)).toBe(80);
    expect(text.endsWith('…')).toBe(true);
    expect(text).toContain('oxc.rs/docs/guide  Mozilla/5.0');
  });

  it('keeps some of the user agent after a long path', () => {
    const path = `/${'a'.repeat(120)}`;
    const text = line(entry({ path }), 80);
    expect(text.endsWith(`oxc.rs${path}  Mozilla/5.0 (Ma…`)).toBe(true);
  });

  it('ends after the duration when an older platform sends no host, path or user agent', () => {
    const old: RequestEntry = {
      timestamp: '2026-12-11 17:01:14',
      type: 'static',
      method: 'GET',
      status: '200',
      bytes: 512,
      durationMs: 11,
    };
    expect(line(old)).toBe(`${TIME} GET  200 static   11ms`);
    expect(line(entry({ host: '', path: '', userAgent: '' }))).toBe(
      `${TIME} GET  200 static   11ms`,
    );
  });

  it('shows the host alone when the path is not recorded', () => {
    expect(line(entry({ path: '', userAgent: '' }))).toBe(`${TIME} GET  200 static   11ms  oxc.rs`);
  });

  it('drops terminal control sequences a visitor put in the path or user agent', () => {
    const text = requestLine(
      entry({ path: '/x\u001b]8;;https://evil.test\u0007y', userAgent: 'bot\u001b[2J\r\nz' }),
      200,
    );
    expect(text).not.toContain('\u001b]');
    expect(text).not.toContain('\u001b[2J');
    expect(text).not.toContain('\n');
    expect(stripVTControlCharacters(text)).toContain('oxc.rs/xy  bot  z');
  });
});

describe('void project requests', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('sends --range, --limit and --status, and notes when paths are not recorded', async () => {
    const root = await linkedProject({ slug: 'oxc' });
    const fetchMock = vi.fn(async (_input: unknown) =>
      Response.json({
        data: [entry({ path: '', userAgent: '' })],
        runtimeLogs: 'minimal',
      }),
    );
    vi.stubGlobal('fetch', withPlatformDiscovery(fetchMock));
    const captured = captureOutput();
    await runProjectCommand(root, {
      subcommand: 'requests',
      status: '2xx',
      range: '1d',
      limit: 50,
      json: false,
    });
    captured.restore();

    const url = new URL(String(fetchMock.mock.calls[0]?.[0]));
    expect(url.pathname).toBe('/projects/project_1/requests');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      since: '1d',
      limit: '50',
      status: '2xx',
    });
    const text = stripVTControlCharacters(captured.output());
    expect(text).toContain('Request paths and user agents are not recorded on this platform.');
    expect(text).toContain(`${TIME} GET  200 static   11ms  oxc.rs`);
    expect(text).toContain('1 request');
  });

  it('says when the list stops at --limit', async () => {
    const root = await linkedProject({ slug: 'oxc' });
    vi.stubGlobal(
      'fetch',
      withPlatformDiscovery(vi.fn(async () => Response.json({ data: [entry(), entry()] }))),
    );
    const captured = captureOutput();
    await runProjectCommand(root, {
      subcommand: 'requests',
      status: '',
      range: '1d',
      limit: 2,
      json: false,
    });
    captured.restore();
    const text = stripVTControlCharacters(captured.output());
    expect(text).toContain('2 requests, the newest in the last 1d');
    expect(text).toContain(`${TIME} GET  200 static   11ms  oxc.rs/docs/guide  Mozilla/5.0`);
    expect(text).not.toContain('not recorded');
  });

  it('prints the API rows as JSON with --json', async () => {
    const root = await linkedProject({ slug: 'oxc' });
    const data = [entry(), entry({ status: '404', path: '/missing' })];
    vi.stubGlobal(
      'fetch',
      withPlatformDiscovery(vi.fn(async () => Response.json({ data, runtimeLogs: 'minimal' }))),
    );
    const captured = captureOutput();
    await runProjectCommand(root, {
      subcommand: 'requests',
      status: '',
      range: '1h',
      limit: 200,
      json: true,
    });
    captured.restore();
    expect(JSON.parse(captured.output())).toEqual(data);
  });
});
