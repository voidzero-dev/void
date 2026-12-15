import { describe, expect, it } from 'vite-plus/test';
import {
  CSP_REPORT_LINES_PER_WINDOW,
  CSP_REPORT_MAX_BATCH,
  CSP_REPORT_MAX_BYTES,
  createCspReportHandler,
} from '../../src/runtime/csp/report.ts';

function legacyReport(fields: Record<string, string>): Request {
  return new Request('https://app.example/_void/csp-report', {
    method: 'POST',
    headers: { 'content-type': 'application/csp-report' },
    body: JSON.stringify({ 'csp-report': fields }),
  });
}

function reportingApiBatch(bodies: Array<Record<string, string>>): Request {
  return new Request('https://app.example/_void/csp-report', {
    method: 'POST',
    headers: { 'content-type': 'application/reports+json' },
    body: JSON.stringify(bodies.map((body) => ({ type: 'csp-violation', body }))),
  });
}

function setup(options: { dev?: boolean } = {}) {
  const lines: Array<string> = [];
  let time = 1_000_000;
  const handle = createCspReportHandler({
    routePattern: (path) => (path.startsWith('/users/') ? '/users/[id]' : undefined),
    write: (line) => lines.push(line),
    now: () => time,
    ...options,
  });
  return {
    lines,
    handle,
    advance: (ms: number) => {
      time += ms;
    },
  };
}

describe('CSP report endpoint', () => {
  it('logs the directive, blocked origin and route pattern, never a URL', async () => {
    const { lines, handle } = setup();
    const response = await handle(
      legacyReport({
        'document-uri': 'https://app.example/users/42?email=ada@example.com',
        'effective-directive': 'img-src',
        'blocked-uri': 'https://i.imgur.com/private/ada.png?token=secret',
        disposition: 'report',
      }),
    );
    expect(response.status).toBe(204);
    expect(lines).toEqual([
      'CSP report (report-only): img-src blocked https://i.imgur.com on /users/[id]',
    ]);
  });

  it('reads Reporting API batches, inline, schemes and extensions', async () => {
    const { lines, handle } = setup();
    await handle(
      reportingApiBatch([
        {
          documentURL: 'https://app.example/',
          effectiveDirective: 'script-src-elem',
          blockedURL: 'inline',
        },
        {
          documentURL: 'https://app.example/',
          effectiveDirective: 'script-src-elem',
          blockedURL: 'chrome-extension://abcdef/content.js',
        },
        { documentURL: 'https://app.example/', effectiveDirective: 'img-src', blockedURL: 'data' },
      ]),
    );
    expect(lines).toEqual([
      'CSP report: script-src-elem blocked inline on an unknown page',
      'CSP report: script-src-elem blocked chrome-extension: on an unknown page',
      'CSP report: img-src blocked data: on an unknown page',
    ]);
  });

  it('prints what to change in dev', async () => {
    const { lines, handle } = setup({ dev: true });
    await handle(
      legacyReport({
        'document-uri': 'https://app.example/users/42',
        'effective-directive': 'style-src-elem',
        'blocked-uri': 'https://fonts.googleapis.com/css2?family=Inter',
        disposition: 'report',
      }),
    );
    await handle(
      legacyReport({
        'document-uri': 'https://app.example/users/42',
        'effective-directive': 'script-src-elem',
        'blocked-uri': 'inline',
      }),
    );
    expect(lines).toEqual([
      'CSP would block style-src-elem https://fonts.googleapis.com on /users/[id]\n  → add it to csp.directives.styleSrc in void.config.ts',
      'CSP blocked script-src-elem inline on /users/[id]\n  → an inline <script> without a nonce: pass nonce={useNonce()}\n    docs: https://void.cloud/guide/pages-routing/content-security-policy#use-nonce',
    ]);
  });

  it('logs each violation once a minute, then 50 lines a minute and one summary', async () => {
    const { lines, handle, advance } = setup();
    const violation = (i: number) =>
      legacyReport({
        'document-uri': 'https://app.example/users/1',
        'effective-directive': 'img-src',
        'blocked-uri': `https://host-${i}.example/a.png`,
      });
    // The same violation from many visitors is one line.
    for (let i = 0; i < 5; i++) {
      await handle(violation(0));
    }
    expect(lines).toHaveLength(1);
    for (let i = 1; i < 200; i++) {
      await handle(violation(i));
    }
    expect(lines).toHaveLength(CSP_REPORT_LINES_PER_WINDOW);
    advance(60_000);
    await handle(violation(0));
    expect(lines.slice(CSP_REPORT_LINES_PER_WINDOW)).toEqual([
      'CSP reports: 150 more in the last minute, not logged (limit 50/min)',
      'CSP report: img-src blocked https://host-0.example on /users/[id]',
    ]);
  });

  it('remembers nothing past the cap, so a flood of unique reports holds no memory', async () => {
    const { lines, handle, advance } = setup();
    const violation = (i: number) =>
      legacyReport({
        'document-uri': 'https://app.example/users/1',
        'effective-directive': 'img-src',
        'blocked-uri': `https://host-${i}.example/a.png`,
      });
    for (let i = 0; i < CSP_REPORT_LINES_PER_WINDOW; i++) {
      await handle(violation(i));
    }
    // Past the cap a report isn't kept for deduping, so each repeat counts as suppressed.
    for (let i = 0; i < 3; i++) {
      await handle(violation(CSP_REPORT_LINES_PER_WINDOW));
    }
    advance(60_000);
    await handle(violation(0));
    expect(lines.slice(CSP_REPORT_LINES_PER_WINDOW)).toEqual([
      'CSP reports: 3 more in the last minute, not logged (limit 50/min)',
      'CSP report: img-src blocked https://host-0.example on /users/[id]',
    ]);
  });

  it('drops a report whose directive is not a plain directive name', async () => {
    const { lines, handle } = setup();
    for (const directive of [
      'img-src\nCSP report: script-src blocked https://forged.example on /admin',
      'img-src\tx',
      '\u001b[31mimg-src',
      'IMG-SRC',
      '',
    ]) {
      await handle(
        legacyReport({
          'document-uri': 'https://app.example/',
          'effective-directive': directive,
          'blocked-uri': 'inline',
        }),
      );
    }
    expect(lines).toEqual([]);
    // `violated-directive` carries the policy's sources after the name.
    await handle(
      legacyReport({
        'document-uri': 'https://app.example/',
        'violated-directive': "img-src 'self'",
        'blocked-uri': 'data',
      }),
    );
    expect(lines).toEqual(['CSP report: img-src blocked data: on an unknown page']);
  });

  it('gives attribute violations advice a nonce cannot fix', async () => {
    const { lines, handle } = setup({ dev: true });
    for (const directive of ['script-src-attr', 'style-src-attr']) {
      await handle(
        legacyReport({
          'document-uri': 'https://app.example/',
          'effective-directive': directive,
          'blocked-uri': 'inline',
        }),
      );
    }
    expect(lines).toEqual([
      'CSP blocked script-src-attr inline on an unknown page\n  → an inline event handler, such as onclick="…": attach it from a script instead',
      'CSP blocked style-src-attr inline on an unknown page\n  → a style="…" attribute: use a class, or allow it with styleSrcAttr: ["\'unsafe-inline\'"], as the baseline does',
    ]);
  });

  it('drops a body over 16 KB, by header or by streamed size', async () => {
    const { lines, handle } = setup();
    const big = JSON.stringify({
      'csp-report': {
        'effective-directive': 'img-src',
        'blocked-uri': 'https://a.example',
        padding: 'x'.repeat(CSP_REPORT_MAX_BYTES),
      },
    });
    const declared = new Request('https://app.example/_void/csp-report', {
      method: 'POST',
      headers: { 'content-length': String(big.length) },
      body: big,
    });
    expect((await handle(declared)).status).toBe(204);
    const bytes = new TextEncoder().encode(big);
    const streamed = new Request('https://app.example/_void/csp-report', {
      method: 'POST',
      body: new ReadableStream({
        start(controller) {
          for (let offset = 0; offset < bytes.length; offset += 1024) {
            controller.enqueue(bytes.slice(offset, offset + 1024));
          }
          controller.close();
        },
      }),
      // @ts-expect-error Node needs this for a stream body.
      duplex: 'half',
    });
    expect((await handle(streamed)).status).toBe(204);
    expect(lines).toEqual([]);
  });

  it(`reads at most ${CSP_REPORT_MAX_BATCH} reports from one batch`, async () => {
    const { lines, handle } = setup();
    await handle(
      reportingApiBatch(
        Array.from({ length: 30 }, (_, i) => ({
          documentURL: 'https://app.example/',
          effectiveDirective: 'img-src',
          blockedURL: `https://h${i}.example/`,
        })),
      ),
    );
    expect(lines).toHaveLength(CSP_REPORT_MAX_BATCH);
  });

  it('answers 204 to a body that is not a report', async () => {
    const { lines, handle } = setup();
    const response = await handle(
      new Request('https://app.example/_void/csp-report', { method: 'POST', body: 'not json' }),
    );
    expect(response.status).toBe(204);
    expect(lines).toEqual([]);
  });
});
