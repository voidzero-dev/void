import { describe, expect, it } from 'vite-plus/test';
import { validateConfig } from '../../src/config.ts';
import { CSP_BASELINE, cspConfigProblems, cspHeader } from '../../src/runtime/csp/policy.ts';

const NONCE = 'rT0pXq3vK9wYb2LmZs8eNg==';

describe('cspHeader', () => {
  it('sends the baseline for csp: true', () => {
    expect(cspHeader({}, { nonce: NONCE })).toEqual([
      'Content-Security-Policy',
      [
        "default-src 'self'",
        `script-src 'self' 'nonce-${NONCE}' 'strict-dynamic'`,
        `style-src 'self' 'nonce-${NONCE}'`,
        "style-src-attr 'unsafe-inline'",
        "img-src 'self' data: blob:",
        "font-src 'self'",
        "connect-src 'self'",
        "object-src 'none'",
        "base-uri 'none'",
        "frame-ancestors 'self'",
        'report-uri /_void/csp-report',
      ].join('; '),
    ]);
  });

  it('replaces a baseline directive the app lists, and adds the nonce and hashes', () => {
    const [name, value] = cspHeader(
      {
        directives: {
          scriptSrc: ["'self'", "'strict-dynamic'", "'wasm-unsafe-eval'"],
          imgSrc: ["'self'", 'https://avatars.githubusercontent.com'],
          frameSrc: ['https://www.youtube-nocookie.com'],
        },
        reportOnly: true,
      },
      { nonce: NONCE, scriptHashes: ["'sha256-abc='"] },
    );
    expect(name).toBe('Content-Security-Policy-Report-Only');
    expect(value).toContain(
      `script-src 'self' 'nonce-${NONCE}' 'strict-dynamic' 'wasm-unsafe-eval' 'sha256-abc='`,
    );
    expect(value).toContain("img-src 'self' https://avatars.githubusercontent.com;");
    // Unlisted directives keep the baseline; others go between it and the closing group.
    expect(value).toContain(
      "connect-src 'self'; frame-src https://www.youtube-nocookie.com; object-src 'none'",
    );
  });

  it('adds what the Vite dev server needs only in dev', () => {
    const [, dev] = cspHeader({}, { nonce: NONCE, dev: true });
    expect(dev).toContain("connect-src 'self' ws://localhost:* ws://127.0.0.1:*");
    expect(dev).toContain("worker-src 'self' blob:");
    const [, prod] = cspHeader({}, { nonce: NONCE });
    expect(prod).not.toContain('ws://');
    expect(prod).not.toContain('worker-src');
  });

  it('points reports where report says', () => {
    expect(cspHeader({ report: false }, { nonce: NONCE })[1]).not.toContain('report-uri');
    expect(cspHeader({ report: 'https://collector.example/csp' }, { nonce: NONCE })[1]).toMatch(
      /; report-uri https:\/\/collector\.example\/csp$/,
    );
  });

  it('drops a source that would end the directive, and says so', () => {
    const dropped: Array<[string, unknown]> = [];
    const [, value] = cspHeader(
      {
        directives: {
          frameSrc: ['https://ok.example', "https://x.example; script-src 'unsafe-inline'"],
        },
      },
      { nonce: NONCE, onInvalid: (directive, source) => dropped.push([directive, source]) },
    );
    expect(value).toContain('frame-src https://ok.example;');
    expect(value).not.toContain('x.example');
    expect(value.match(/script-src/g)).toHaveLength(1);
    expect(dropped).toEqual([['frameSrc', "https://x.example; script-src 'unsafe-inline'"]]);
  });

  it('writes a directive without sources on its own', () => {
    expect(
      cspHeader({ directives: { upgradeInsecureRequests: [] } }, { nonce: NONCE })[1],
    ).toContain("connect-src 'self'; upgrade-insecure-requests; object-src");
  });

  it('never mutates the baseline', () => {
    cspHeader({}, { nonce: NONCE, scriptHashes: ["'sha256-abc='"] });
    expect(CSP_BASELINE.scriptSrc).toEqual(["'self'", "'strict-dynamic'"]);
  });
});

describe('csp config validation', () => {
  it('accepts true, false and a policy', () => {
    expect(cspConfigProblems(true)).toEqual([]);
    expect(cspConfigProblems(false)).toEqual([]);
    expect(
      cspConfigProblems({ directives: { imgSrc: ["'self'"] }, reportOnly: true, report: '/csp' }),
    ).toEqual([]);
  });

  // void.config.ts drops such keys when it loads; middleware can still set one.
  it('keeps the baseline for a directive set to undefined', () => {
    const csp = { directives: { imgSrc: undefined, frameSrc: ['https://example.com'] } };
    const [, value] = cspHeader(csp, { nonce: NONCE });
    expect(value).toContain("img-src 'self' data: blob:;");
    expect(value).toContain('frame-src https://example.com;');
  });

  it("fails the build on Hono's NONCE, a nonce source or a source with a separator", () => {
    const NONCE_FN = () => "'nonce-x'";
    expect(() =>
      validateConfig({ csp: { directives: { scriptSrc: ["'self'", NONCE_FN] } } }),
    ).toThrow(/remove NONCE from hono\/secure-headers/);
    expect(() => validateConfig({ csp: { directives: { scriptSrc: ["'nonce-abc'"] } } })).toThrow(
      /Void adds the request's nonce itself/,
    );
    expect(() =>
      validateConfig({ csp: { directives: { imgSrc: ['a.example b.example'] } } }),
    ).toThrow(/"a\.example b\.example" is not a CSP source/);
    expect(() => validateConfig({ csp: { directives: { 'img-src': ["'self'"] } } })).toThrow(
      /camelCase/,
    );
    expect(() => validateConfig({ csp: { scriptSrc: ["'self'"] } })).toThrow(
      /csp\.scriptSrc is not a CSP option/,
    );
    expect(() => validateConfig({ csp: 'strict' })).toThrow(
      /csp must be true, false, or an object/,
    );
  });
});
