import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { afterEach, describe, expect, it } from 'vite-plus/test';
import { generateRouteTypes } from '../../src/codegen/route-types.ts';
import { compileRouteTable } from '../../src/router/compile.ts';
import {
  canonicalMiddlewarePathname,
  matchMiddlewareGlob,
  matchesMiddlewareMatcher,
} from '../../src/router/matcher.ts';
import { scanMiddlewareSync } from '../../src/router/scan.ts';
import { createRoutingRuntime } from '../../src/runtime/routing/index.ts';

const roots: Array<string> = [];

function createMiddlewareDir(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'void-mw-matcher-'));
  roots.push(root);
  const mwDir = join(root, 'middleware');
  mkdirSync(mwDir, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    const full = join(mwDir, name);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content);
  }
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe('middleware matcher matching', () => {
  it('canonicalizes percent-encoded and dot segments before matching', () => {
    expect(canonicalMiddlewarePathname('/%61dmin/users')).toBe('/admin/users');
    expect(canonicalMiddlewarePathname('/foo/../admin/./users')).toBe('/admin/users');
    expect(canonicalMiddlewarePathname('/assets/../admin/secret')).toBe('/admin/secret');
    expect(canonicalMiddlewarePathname('/admin//users/')).toBe('/admin/users');

    expect(matchMiddlewareGlob('/admin/**', '/admin')).toBe(true);
    expect(matchMiddlewareGlob('/admin/**', '/admin/users')).toBe(true);
    expect(matchMiddlewareGlob('/admin/**', '/%61dmin/users')).toBe(true);
    expect(matchMiddlewareGlob('/admin/**', '/foo/../admin/secret')).toBe(true);
    expect(matchMiddlewareGlob('/admin/**', '/admin-panel')).toBe(false);
    expect(matchMiddlewareGlob('/admin/*', '/admin/users')).toBe(true);
    expect(matchMiddlewareGlob('/admin/*', '/admin')).toBe(false);
    expect(matchMiddlewareGlob('/admin/*', '/admin/users/1')).toBe(false);
  });

  it('applies positive inclusions and ! exclusions', () => {
    const matcher = ['/**', '!/assets/**', '!/health'];
    expect(matchesMiddlewareMatcher(matcher, '/')).toBe(true);
    expect(matchesMiddlewareMatcher(matcher, '/admin')).toBe(true);
    expect(matchesMiddlewareMatcher(matcher, '/assets/app.js')).toBe(false);
    expect(matchesMiddlewareMatcher(matcher, '/assets/../admin')).toBe(true);
    expect(matchesMiddlewareMatcher(matcher, '/health')).toBe(false);
  });
});

describe('scanMiddlewareSync with matcher', () => {
  it('reads static matcher exports and omits matcher when absent', () => {
    const root = createMiddlewareDir({
      '01.logger.ts': 'export default (_c, next) => next();',
      '02.admin.ts': `import type { MiddlewareMatcher } from 'void/routes';
export const matcher = ['/admin/**'] satisfies MiddlewareMatcher;
export default (_c, next) => next();`,
      '03.single.ts': `export const matcher = '/api/**' as const;
export default (_c, next) => next();`,
    });

    expect(scanMiddlewareSync(root)).toEqual([
      { order: 1, filePath: '01.logger.ts' },
      { order: 2, filePath: '02.admin.ts', matcher: ['/admin/**'] },
      { order: 3, filePath: '03.single.ts', matcher: ['/api/**'] },
    ]);
  });

  it('rejects empty, invalid, or dynamic matchers', () => {
    const emptyRoot = createMiddlewareDir({
      '01.empty.ts': `export const matcher = [];
export default (_c, next) => next();`,
    });
    expect(() => scanMiddlewareSync(emptyRoot)).toThrow('Matcher array cannot be empty');

    const badPrefixRoot = createMiddlewareDir({
      '01.bad.ts': `export const matcher = ['admin/**'];
export default (_c, next) => next();`,
    });
    expect(() => scanMiddlewareSync(badPrefixRoot)).toThrow("Patterns must start with '/' or '!/'");

    const dynamicRoot = createMiddlewareDir({
      '01.dynamic.ts': `const p = '/admin/**';
export const matcher = [p];
export default (_c, next) => next();`,
    });
    expect(() => scanMiddlewareSync(dynamicRoot)).toThrow('Matcher entries must be static');
  });
});

describe('compileRouteTable and runtime middlewareMatcher', () => {
  it('wraps only middleware with matchers and skips non-matching requests at runtime', async () => {
    const code = compileRouteTable(
      {
        routes: [],
        middleware: [
          { order: 1, filePath: '01.global.ts' },
          { order: 2, filePath: '02.admin.ts', matcher: ['/admin/**'] },
        ],
        jobs: [],
        queues: [],
        pages: { pages: [], layouts: [], namedLayouts: [] },
      },
      '/routes',
      '/middleware',
      '/crons',
      '/queues',
      null,
      {
        runtimeEnvPath: '/env',
        projectRoot: '/project',
        homeDir: '/home',
        reactRefresh: false,
        auth: null,
      },
    );

    expect(code).toContain('app.use(middleware0);');
    expect(code).toContain(
      'app.use(__routingRuntime.middlewareMatcher(middleware1, ["/admin/**"]));',
    );

    const app = new Hono();
    const runtime = createRoutingRuntime(app, { nodeTarget: true });
    const calls: Array<string> = [];
    app.use(
      runtime.middlewareMatcher(
        async (_c, next) => {
          calls.push('admin');
          await next();
        },
        ['/admin/**', '!/admin/public'],
      ),
    );
    app.all('*', (c) => c.text('ok'));

    expect((await app.request('/about')).status).toBe(200);
    expect((await app.request('/admin/public')).status).toBe(200);
    expect(calls).toEqual([]);

    expect((await app.request('/%61dmin/users')).status).toBe(200);
    expect((await app.request('/foo/../admin/settings')).status).toBe(200);
    expect(calls).toEqual(['admin', 'admin']);
  });
});

describe('generateRouteTypes MiddlewareMatcher', () => {
  it('emits MiddlewareMatcher derived from routes and pages', () => {
    const { dts } = generateRouteTypes(
      {
        routes: [
          {
            pattern: '/admin/users',
            methods: ['GET'],
            params: [],
            catchAll: false,
            env: null,
            filePath: 'admin/users.ts',
          },
        ],
        middleware: [],
        jobs: [],
        queues: [],
        pages: { pages: [], layouts: [], namedLayouts: [] },
      },
      '/project/routes',
      '/project/.void',
    );

    expect(dts).toContain('export type MiddlewareMatcher =');
    expect(dts).toContain('MiddlewareRoutePrefix<RoutePath | EncodedRoutePath>');
  });
});
