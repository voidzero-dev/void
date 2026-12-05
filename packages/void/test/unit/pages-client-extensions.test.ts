import type { Plugin } from 'vite';
import { describe, expect, it, vi } from 'vite-plus/test';
import { createPagesClientContext } from '../../src/pages/client-context.ts';
import {
  clientPages,
  collectClientExtensions,
  generateClientExtensionCode,
} from '../../src/pages/client-extensions.ts';
import type { VoidRouter } from '../../src/pages/client.ts';
import type { PageDefinition, PageScanResult } from '../../src/pages/types.ts';

const page = (pattern: string, metadata?: PageDefinition['metadata']) =>
  ({ pattern, metadata }) as PageDefinition;

const scan = (pages: Array<PageDefinition>): PageScanResult => ({
  pages,
  layouts: [],
  namedLayouts: [],
});

describe('Pages client extensions', () => {
  it('lists pages once each in page-file route syntax', () => {
    expect(
      clientPages(
        scan([
          page('/', { title: 'Home' }),
          page('/users/:id'),
          page('/docs/:slug{.+}'),
          page('/files/*'),
          page('/users/:id'),
        ]),
      ),
    ).toEqual([
      { path: '/', title: 'Home' },
      { path: '/users/[id]' },
      { path: '/docs/[...slug]' },
      { path: '/files/[...path]' },
    ]);
  });

  it('collects api.voidPagesClient from Vite plugins in order', () => {
    const plugins = [
      { name: 'first', api: { voidPagesClient: { module: 'first/client', options: { a: 1 } } } },
      { name: 'unrelated', api: { other: true } },
      { name: 'plain' },
      { name: 'second', api: { voidPagesClient: { module: 'second/client' } } },
    ] as Array<Plugin>;
    expect(collectClientExtensions(plugins)).toEqual([
      { module: 'first/client', options: { a: 1 } },
      { module: 'second/client' },
    ]);
  });

  it('rejects an extension without a module specifier', () => {
    const plugins = [{ name: 'broken', api: { voidPagesClient: {} } }] as Array<Plugin>;
    expect(() => collectClientExtensions(plugins)).toThrow(
      'Vite plugin "broken" sets api.voidPagesClient without a module specifier.',
    );
  });

  it('adds no client code without extensions', () => {
    expect(generateClientExtensionCode(scan([page('/')]), [])).toBe('');
  });

  it('calls each extension with the page context and its options', () => {
    const code = generateClientExtensionCode(scan([page('/', { title: 'Home' })]), [
      { module: 'first/client', options: { navigate: true } },
      { module: 'second/client' },
    ]);
    expect(code).toContain('import __voidClientExtension0 from "first/client";');
    expect(code).toContain('import __voidClientExtension1 from "second/client";');
    expect(code).toContain(
      'const __voidClientContext = __voidPagesClientContext(router, matchRoute, [{"path":"/","title":"Home"}]);',
    );
    expect(code).toContain('__voidClientExtension0(__voidClientContext, {"navigate":true});');
    expect(code).toContain('__voidClientExtension1(__voidClientContext, null);');
  });

  it('matches decoded pathnames against the route matcher', () => {
    const matchRoute = vi.fn((path: string) => (path.startsWith('/users/') ? 'users' : null));
    const context = createPagesClientContext({} as VoidRouter, matchRoute, [
      { path: '/users/[id]' },
    ]);
    expect(context.matchPage('/users/J%C3%BCrgen')).toBe(true);
    expect(matchRoute).toHaveBeenCalledWith('/users/Jürgen');
    expect(context.matchPage('/missing')).toBe(false);
    expect(context.pages).toEqual([{ path: '/users/[id]' }]);
  });
});
