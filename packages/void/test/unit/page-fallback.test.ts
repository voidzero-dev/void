import { HTTPException } from 'hono/http-exception';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { createActionErrorFromResponse } from '../../src/pages/action-result.ts';
import { reportPageError, showTerminalPageError } from '../../src/pages/boundary-client.ts';
import {
  PAGE_FALLBACK_ATTRIBUTE,
  pageFallbackDevDetail,
  pageFallbackDocument,
  pageFallbackMarkup,
} from '../../src/pages/page-fallback/index.ts';

afterEach(() => {
  vi.unstubAllGlobals();
});

const fallback = {
  status: 500,
  origin: 'server' as const,
  id: '8a1b2c3d4e5f6789-SJC',
  url: '/users?tab=<all>',
  time: new Date('2026-12-14T10:32:07.123Z'),
};

function text(html: string): string {
  return html
    .replaceAll(/<svg[\s\S]*?<\/svg>/g, '')
    .replaceAll(/<[^>]+>/g, ' ')
    .replaceAll(/\s+/g, ' ')
    .trim();
}

describe('Pages fallback screen', () => {
  it('shows the status, origin, reference and recovery links without dev details', () => {
    const html = pageFallbackMarkup(fallback);
    expect(html).toContain(PAGE_FALLBACK_ATTRIBUTE);
    expect(text(html)).toBe(
      "This page couldn't load 500 server Something went wrong on our side. Try again, or go back home. If it keeps happening, send us the reference. Try again Go home Reference 8a1b2c3d4e5f6789-SJC Copy 2026-12-14 10:32:07 UTC",
    );
    expect(html).toContain('href="/users?tab=&lt;all&gt;"');
    expect(html).toContain('href="/"');
    expect(html).not.toContain('dev only');
  });

  it('is a complete document with its style, nonce and copy script inline', () => {
    const html = pageFallbackDocument(fallback, ' nonce="abc"');
    expect(html.startsWith('<!doctype html>')).toBe(true);
    expect(html).toContain('<style nonce="abc">');
    expect(html).toContain('<script nonce="abc">');
    expect(html).toContain('prefers-color-scheme: dark');
    expect(html).not.toMatch(/<(?:link|img)\b|\bsrc=/);
  });

  it('shows where a server failure happened, its message and stack in dev', () => {
    const error = new Error('Layout exploded');
    error.stack = [
      'Error: Layout exploded',
      '    at render (/work/app/node_modules/react-dom/server.js:1:1)',
      '    at Layout (/work/app/pages/layout.tsx:3:9)',
    ].join('\n');
    const dev = pageFallbackDevDetail(error, 'threw during render', '/work/app');
    expect(dev).toEqual({
      where: 'pages/layout.tsx threw during render',
      message: 'Error: Layout exploded',
      stack: error.stack.split('\n').slice(1).join('\n'),
    });
    expect(text(pageFallbackMarkup({ ...fallback, dev }))).toContain(
      'dev only pages/layout.tsx threw during render Error: Layout exploded',
    );
    expect(text(pageFallbackMarkup({ ...fallback, dev }))).toContain(
      'The page reloads when you save a fix.',
    );
  });

  it('names the file from a browser stack, in V8 and Firefox formats', () => {
    for (const frame of [
      '    at Crash (http://localhost:5173/pages/crash.tsx?t=1700000000:4:11)',
      'Crash@http://localhost:5173/pages/crash.tsx?t=1700000000:4:11',
    ]) {
      const error = new Error('boom');
      error.stack = [
        'Error: boom',
        '    at renderWithHooks (http://localhost:5173/node_modules/.vite/deps/react-dom.js:1:1)',
        frame,
      ].join('\n');
      expect(pageFallbackDevDetail(error).where).toBe('pages/crash.tsx threw');
    }
  });

  it('shows each cause, with the stack of the innermost, and thrown values that are not errors', () => {
    const cause = new TypeError('No such table');
    cause.stack = 'TypeError: No such table\n    at query (/work/app/db.ts:1:1)';
    expect(
      pageFallbackDevDetail(
        new Error('Unable to render Pages error boundary', { cause }),
        undefined,
        '/work/app',
      ),
    ).toEqual({
      where: 'db.ts threw',
      message: 'Error: Unable to render Pages error boundary\nCaused by: TypeError: No such table',
      stack: '    at query (/work/app/db.ts:1:1)',
    });
    expect(pageFallbackDevDetail('layout failed')).toEqual({ message: 'layout failed' });
    expect(pageFallbackDevDetail(Object.create(null)).message).toBeTypeOf('string');
  });
});

describe('reportPageError', () => {
  it('reports a browser failure once with its id, and keeps details to dev', () => {
    const report = vi.fn();
    vi.stubGlobal('reportError', report);
    const error = new Error('SECRET_COMPONENT_DETAILS');
    const production = reportPageError(error);
    expect(production).toEqual({
      status: 500,
      message: 'Internal Server Error',
      id: expect.stringMatching(/^[0-9a-f]{16}$/),
      origin: 'browser',
    });
    expect(reportPageError(error)).toBe(production);
    expect(report).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledWith(error);
    expect((error as Error & { pageErrorId?: string }).pageErrorId).toBe(production.id);

    const dev = reportPageError(new Error('Visible in dev'), true);
    expect(dev).toMatchObject({ message: 'Visible in dev', origin: 'browser' });
    expect(dev.stack).toContain('Visible in dev');
  });

  it('reports a thrown primitive as the cause of an Error that carries the id', () => {
    const report = vi.fn();
    vi.stubGlobal('reportError', report);
    const pageError = reportPageError(undefined);
    const reported = report.mock.calls[0][0] as Error & { pageErrorId: string };
    expect(reported).toBeInstanceOf(Error);
    expect(reported.cause).toBeUndefined();
    expect(reported.pageErrorId).toBe(pageError.id);
  });

  it('reports a frozen error as the cause of an Error that carries the id', () => {
    const report = vi.fn();
    vi.stubGlobal('reportError', report);
    const frozen = Object.freeze(new Error('oops'));
    const pageError = reportPageError(frozen);
    expect(reportPageError(frozen)).toBe(pageError);
    expect(report).toHaveBeenCalledOnce();
    const reported = report.mock.calls[0][0] as Error & { pageErrorId: string };
    expect([reported.message, reported.cause, reported.pageErrorId]).toEqual([
      'oops',
      frozen,
      pageError.id,
    ]);
  });

  it.each([
    [401, 'Unauthorized', 'Please sign in', 'Please sign in'],
    [403, 'Forbidden', 'Access denied', 'Access denied'],
    [
      503,
      'Service Unavailable',
      'SECRET_SERVER_DETAILS',
      'Action failed with 503 Service Unavailable',
    ],
  ] as const)(
    'labels an action error from HTTP %s as the server answer',
    async (status, statusText, body, message) => {
      vi.stubGlobal('reportError', vi.fn());
      const error = await createActionErrorFromResponse(
        new Response(body, { status, statusText, headers: { 'Content-Type': 'text/plain' } }),
        '/settings',
      );
      expect(reportPageError(error)).toMatchObject({ status, message, origin: 'server' });
      // oxlint-disable-next-line typescript/no-misused-spread -- Exercise classification after the error loses its prototype.
      expect(reportPageError({ ...error, message: error.message })).toMatchObject({
        status,
        message,
      });
    },
  );
});

describe('showTerminalPageError', () => {
  it.each([
    [new HTTPException(503, { message: 'Billing is down' }), 503],
    [new Error('SECRET_COMPONENT_DETAILS'), 500],
  ])('shows the status of %s on the fallback screen', (error, status) => {
    vi.stubGlobal('reportError', vi.fn());
    vi.stubGlobal('window', { location: new URL('https://app.test/billing') });
    vi.stubGlobal('history', { state: null, replaceState: vi.fn() });
    const template = { innerHTML: '', content: { querySelectorAll: () => [] } };
    vi.stubGlobal('document', {
      createElement: (tag: string) => (tag === 'template' ? template : {}),
      querySelector: () => null,
      body: { replaceChildren: vi.fn() },
    });
    showTerminalPageError(undefined, { error });
    expect(text(template.innerHTML)).toContain(`${status} browser`);
    expect(template.innerHTML).not.toContain('SECRET_');
  });
});
