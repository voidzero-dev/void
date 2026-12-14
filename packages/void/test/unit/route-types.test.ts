import { describe, expect, it } from 'vite-plus/test';
import { generateRouteTypes } from '../../src/codegen/route-types.ts';
import type { PageDefinition } from '../../src/pages/types.ts';
import type { ScanResult } from '../../src/router/scan.ts';

const pageRenderingDefaults = {
  ssrMode: 'auto',
  prerenderMode: 'auto',
  renderMode: 'server',
  shouldPrerender: false,
} satisfies Pick<PageDefinition, 'ssrMode' | 'prerenderMode' | 'renderMode' | 'shouldPrerender'>;

function makeScan({
  routes = [],
  websockets,
  pages = [],
}: {
  routes?: ScanResult['routes'];
  websockets?: ScanResult['websockets'];
  pages?: Array<PageDefinition>;
} = {}): ScanResult {
  return {
    routes,
    websockets,
    middleware: [],
    jobs: [],
    queues: [],
    pages: { pages, layouts: [], namedLayouts: [] },
  };
}

describe('generateRouteTypes', () => {
  it('generates route type declarations for single-method routes', () => {
    const scan = makeScan({
      routes: [
        {
          pattern: '/api/hello',
          methods: ['GET'],
          params: [],
          catchAll: false,
          env: null,
          filePath: 'api/hello.ts',
        },
      ],
    });

    const { dts } = generateRouteTypes(scan, '/project/routes', '/project/.void');

    expect(dts).toContain('declare module "void/routes"');
    expect(dts).toContain('"/api/hello"');
    expect(dts).toContain('GET: {');
    expect(dts).toContain('typeof import("../routes/api/hello.ts")');
    expect(dts).toContain('input:');
    expect(dts).toContain('output:');
  });

  it('generates multi-method routes', () => {
    const scan = makeScan({
      routes: [
        {
          pattern: '/api/users',
          methods: ['GET', 'POST'],
          params: [],
          catchAll: false,
          env: null,
          filePath: 'api/users/index.ts',
        },
      ],
    });

    const { dts } = generateRouteTypes(scan, '/project/routes', '/project/.void');

    expect(dts).toContain('GET: {');
    expect(dts).toContain('POST: {');
    expect(dts).toContain('typeof import("../routes/api/users/index.ts")');
  });

  it('emits one route key and preserves methods from colliding route files', () => {
    const scan = makeScan({
      routes: [
        {
          pattern: '/api/health',
          methods: ['GET'],
          params: [],
          catchAll: false,
          env: null,
          filePath: 'api/health.ts',
        },
        {
          pattern: '/api/health',
          methods: ['POST'],
          params: [],
          catchAll: false,
          env: null,
          filePath: 'api/health/index.ts',
        },
      ],
    });

    const { dts } = generateRouteTypes(scan, '/project/routes', '/project/.void');
    const routeMap = dts
      .split('  interface RouteMap {')[1]
      .split('  interface WebSocketRouteMap {')[0];

    expect(routeMap.match(/"\/api\/health": \{/g)).toHaveLength(1);
    expect(routeMap).toContain('GET: {');
    expect(routeMap).toContain('POST: {');
    expect(routeMap).toContain('typeof import("../routes/api/health.ts")');
    expect(routeMap).toContain('typeof import("../routes/api/health/index.ts")');
  });

  it('combines colliding environment-specific methods conservatively', () => {
    const scan = makeScan({
      routes: [
        {
          pattern: '/api/health',
          methods: ['GET'],
          params: [],
          catchAll: false,
          env: 'dev',
          filePath: 'api/health.dev.ts',
        },
        {
          pattern: '/api/health',
          methods: ['GET'],
          params: [],
          catchAll: false,
          env: 'prod',
          filePath: 'api/health.prod.ts',
        },
      ],
    });

    const { dts } = generateRouteTypes(scan, '/project/routes', '/project/.void');
    const routeMap = dts
      .split('  interface RouteMap {')[1]
      .split('  interface WebSocketRouteMap {')[0];

    expect(routeMap.match(/"\/api\/health": \{/g)).toHaveLength(1);
    expect(routeMap.match(/GET: \{/g)).toHaveLength(1);
    expect(routeMap).toMatch(/input: .*health\.dev\.ts.* & .*health\.prod\.ts/);
    expect(routeMap).toMatch(/output: .*health\.dev\.ts.* \| .*health\.prod\.ts/);
  });

  it('keeps default-export routes out of RouteMap but in RoutePathMap', () => {
    const scan = makeScan({
      routes: [
        {
          pattern: '/api/legacy',
          methods: [],
          params: [],
          catchAll: false,
          env: null,
          filePath: 'api/legacy.ts',
        },
      ],
    });

    const { dts } = generateRouteTypes(scan, '/project/routes', '/project/.void');
    const routeMap = dts.split('  interface RouteMap {')[1].split('\n  }')[0];
    const pathMap = dts.split('  export interface RoutePathMap {')[1].split('  }')[0];

    expect(routeMap).not.toContain('/api/legacy');
    expect(pathMap).toContain('"/api/legacy": never;');
  });

  it('lists page patterns and their params in PagePathMap, without HTTP routes', () => {
    const page = (pattern: string, params: Array<string>, catchAll: boolean, file: string) => ({
      ...pageRenderingDefaults,
      pattern,
      params,
      catchAll,
      componentPath: file,
      serverPath: null,
      methods: [],
      componentId: file,
    });
    const scan = makeScan({
      routes: [
        {
          pattern: '/api/users/:id',
          methods: ['GET'],
          params: ['id'],
          catchAll: false,
          env: null,
          filePath: 'api/users/[id].ts',
        },
      ],
      pages: [
        page('/about', [], false, 'about.tsx'),
        page('/users/:id', ['id'], false, 'users/[id].tsx'),
        page('/files/:path{.+}', ['path'], true, 'files/[...path].tsx'),
        page('/wild/*', [], true, 'wild/[...].tsx'),
      ],
    });

    const { dts } = generateRouteTypes(scan, '/project/routes', '/project/.void', '/project/pages');
    const pageMap = dts.split('  export interface PagePathMap {')[1].split('  }')[0];

    expect(pageMap).toContain('"/about": never;');
    expect(pageMap).toContain('"/users/[id]": "id";');
    expect(pageMap).toContain('"/users/:id": PagePathMap["/users/[id]"];');
    expect(pageMap).toContain('"/files/[...path]": "path";');
    expect(pageMap).toContain('"/files/:path{.+}": PagePathMap["/files/[...path]"];');
    expect(pageMap).toContain('"/wild/[...]": "*";');
    expect(pageMap).toContain('"/wild/*": PagePathMap["/wild/[...]"];');
    expect(pageMap).not.toContain('/api/users/:id');
  });

  it('handles dynamic params in patterns', () => {
    const scan = makeScan({
      routes: [
        {
          pattern: '/api/users/:id',
          methods: ['GET'],
          params: ['id'],
          catchAll: false,
          env: null,
          filePath: 'api/users/[id].ts',
        },
      ],
    });

    const { dts } = generateRouteTypes(scan, '/project/routes', '/project/.void');

    expect(dts).toContain('"/api/users/[id]": {');
    expect(dts).toContain('/** @deprecated Use "/api/users/[id]" instead. */');
    expect(dts).toContain('"/api/users/:id": RouteMap["/api/users/[id]"];');
    expect(dts).toContain('typeof import("../routes/api/users/[id].ts")');
  });

  it('includes Serialize and ExtractInput helper types', () => {
    const { dts } = generateRouteTypes(makeScan(), '/project/routes', '/project/.void');

    expect(dts).toContain('type Serialize<T>');
    expect(dts).toContain('type ExtractInput<V>');
    expect(dts).toContain('StandardSchemaV1');
  });

  it('includes export {} so declare module is an augmentation', () => {
    const { dts } = generateRouteTypes(makeScan(), '/project/routes', '/project/.void');

    expect(dts).toContain('export {}');
  });

  it('emits RouteName and RewriteDestination aliases on void/routes', () => {
    const scan = makeScan({
      routes: [
        {
          pattern: '/api/hello',
          methods: ['GET'],
          params: [],
          catchAll: false,
          env: null,
          filePath: 'api/hello.ts',
        },
      ],
    });

    const { dts } = generateRouteTypes(scan, '/project/routes', '/project/.void');

    // Both exports must live inside the `declare module "void/routes"` block so
    // consumers importing from `void/routes` pick them up after codegen.
    const moduleBlockStart = dts.indexOf('declare module "void/routes"');
    expect(moduleBlockStart).toBeGreaterThan(-1);
    const moduleBlock = dts.slice(moduleBlockStart);

    expect(moduleBlock).toContain('export type RouteName = keyof RouteMap;');
    // The `(string & {})` trick is load-bearing: it keeps route-name
    // autocomplete while still accepting dynamic paths like `/users/${id}`.
    expect(moduleBlock).toContain('export type RewriteDestination = RouteName | (string & {});');
  });

  it('emits percent-encoded spellings only for fixed segments that need encoding', () => {
    const route = (pattern: string, params: Array<string> = []) => ({
      pattern,
      methods: ['GET'],
      params,
      catchAll: false,
      env: null,
      filePath: `${pattern}.ts`,
    });
    const scan = makeScan({
      routes: [
        route('/café menu'),
        route('/café/:id', ['id']),
        route('/files/:path{.+}', ['path']),
        route('/docs/*'),
        route('/api/users/:id', ['id']),
      ],
    });

    const { dts } = generateRouteTypes(scan, '/project/routes', '/project/.void');
    const encoded = dts.split('  export interface EncodedRoutePathMap {')[1].split('  }')[0];

    expect(encoded.trim().split('\n')).toEqual([
      '"/café menu": "/caf%C3%A9%20menu";',
      '    "/café/[id]": "/caf%C3%A9/[id]";',
      '    "/café/:id": "/caf%C3%A9/:id";',
    ]);
    expect(dts).toContain(
      'type RoutePathUrl = RoutePatternUrl<CheckedRoutePath<RoutePath | EncodedRoutePath>>;',
    );
  });

  it('turns on typed route URLs only when routing.typedRoutes is set', () => {
    const scan = makeScan({
      routes: [
        {
          pattern: '/api/hello',
          methods: ['GET'],
          params: [],
          catchAll: false,
          env: null,
          filePath: 'api/hello.ts',
        },
      ],
    });
    const typesConfig = (dts: string) =>
      dts.split('  export interface RouteTypesConfig {')[1].split('  }')[0];

    const off = generateRouteTypes(scan, '/project/routes', '/project/.void').dts;
    const on = generateRouteTypes(scan, '/project/routes', '/project/.void', undefined, {
      typedRoutes: true,
    }).dts;

    expect(typesConfig(off).trim()).toBe('');
    expect(typesConfig(on).trim()).toBe('typedRoutes: true;');
    expect(on.replace('    typedRoutes: true;\n', '')).toBe(off);
    expect(off).toContain('export type RouteUrlInput = Href | URL | RouteDestination;');
    expect(off).toContain('  ): RouteUrl;');
  });

  it('generates PageActionMap for pages with actions', () => {
    const scan = makeScan({
      pages: [
        {
          ...pageRenderingDefaults,
          pattern: '/users',
          params: [],
          catchAll: false,
          componentPath: 'users/index.vue',
          serverPath: 'users/index.server.ts',
          methods: ['loader', 'action'],
          componentId: 'users',
        },
      ],
    });

    const { dts } = generateRouteTypes(scan, '/project/routes', '/project/.void', '/project/pages');

    expect(dts).toContain('interface PageActionMap');
    expect(dts).toContain('"/users"');
    expect(dts).toContain('typeof import("../pages/users/index.server.ts")');
    expect(dts).toContain('body:');
  });

  it('generates params in PageActionMap for dynamic routes', () => {
    const scan = makeScan({
      pages: [
        {
          ...pageRenderingDefaults,
          pattern: '/users/:id',
          params: ['id'],
          catchAll: false,
          componentPath: 'users/[id].vue',
          serverPath: 'users/[id].server.ts',
          methods: ['loader', 'action'],
          componentId: 'users/[id]',
        },
      ],
    });

    const { dts } = generateRouteTypes(scan, '/project/routes', '/project/.void', '/project/pages');

    expect(dts).toContain('"/users/:id"');
    expect(dts).toContain('params: { id: string }');
  });

  it('joins a .dev + .prod page pair into one PageActionMap key', () => {
    const page = {
      ...pageRenderingDefaults,
      pattern: '/users/:id',
      params: ['id'],
      catchAll: false,
    };
    const scan = makeScan({
      pages: [
        {
          ...page,
          componentPath: 'users/[id].dev.vue',
          serverPath: 'users/[id].dev.server.ts',
          methods: ['action'],
          componentId: 'users/[id].dev',
          env: 'dev',
        },
        {
          ...page,
          componentPath: 'users/[id].prod.vue',
          serverPath: 'users/[id].prod.server.ts',
          methods: ['actions'],
          componentId: 'users/[id].prod',
          env: 'prod',
        },
      ],
    });

    const { dts } = generateRouteTypes(scan, '/project/routes', '/project/.void', '/project/pages');
    const actionMap = dts.split('  interface PageActionMap {')[1];
    const dev = '(typeof import("../pages/users/[id].dev.server.ts"))["action"]';
    const prod = '(typeof import("../pages/users/[id].prod.server.ts"))["actions"]';

    expect(actionMap.split('"/users/:id"')).toHaveLength(2);
    expect(actionMap).toContain(
      [
        '    "/users/[id]": {',
        `      body: ExtractInput<${dev}["__validators"]> extends { body: infer B } ? B : Record<string, unknown>;`,
        `      result: PageActionValueOf<${dev}>;`,
        '      params: { id: string };',
        '    } | {',
        `      actions: { [K in keyof ${prod}]: {`,
        `        body: ExtractInput<${prod}[K]["__validators"]> extends { body: infer B } ? B : Record<string, unknown>;`,
        `        result: PageActionValueOf<${prod}[K]>;`,
      ].join('\n'),
    );
    expect(actionMap).toContain('    "/users/:id": PageActionMap["/users/[id]"];');
  });

  it('generates PageQueryMap from page loader query validators', () => {
    const scan = makeScan({
      pages: [
        {
          ...pageRenderingDefaults,
          pattern: '/admin/payments',
          params: [],
          catchAll: false,
          componentPath: 'admin/payments.vue',
          serverPath: 'admin/payments.server.ts',
          methods: ['loader'],
          componentId: 'admin/payments',
        },
      ],
    });

    const { dts } = generateRouteTypes(scan, '/project/routes', '/project/.void', '/project/pages');
    const schema = 'typeof import("../pages/admin/payments.server.ts")';

    expect(dts).toContain(
      [
        '  export interface PageQueryMap {',
        '    "/admin/payments": {',
        `      input: PageQueryInputFallback<PageQueryInputOf<PageQuerySchema<${schema}>>>;`,
        `      output: PageQueryOutputForPage<${schema}>;`,
        '    };',
        '  }',
      ].join('\n'),
    );
    // The read type follows the same opt-in the payload does.
    expect(dts).toContain(
      '  type PageQueryOutputForPage<M> = M extends { exposeQuery: infer Expose }',
    );
    // The schema comes from the page's exported value, never from the loader's
    // inferred type, which would reference this file back through `void`.
    expect(dts).not.toContain('["loader"]');
    // RouteOptions reads the map, so a page's link query is checked against its schema.
    expect(dts).toContain('  type RouteQueryOptionsForPath<P> = P extends keyof PageQueryMap');
    expect(dts).toContain("      : { query: PageQueryMap[P]['input'] }");
    // One declaration only, or projects without skipLibCheck get TS2300.
    expect(dts.match(/export type RouteUrlArgs/g)).toHaveLength(1);
  });

  it('generates PagePropsMap from page loaders for PageClientProps', () => {
    const page = {
      ...pageRenderingDefaults,
      params: [],
      catchAll: false,
      methods: ['loader'],
    };
    const scan = makeScan({
      pages: [
        {
          ...page,
          pattern: '/people/:username',
          params: ['username'],
          componentPath: 'people/[username].tsx',
          serverPath: 'people/[username].server.ts',
          componentId: 'people/[username]',
          clientProps: true,
        },
        {
          ...page,
          pattern: '/about',
          componentPath: 'about.tsx',
          serverPath: null,
          methods: [],
          componentId: 'about',
        },
      ],
    });

    const { dts } = generateRouteTypes(scan, '/project/routes', '/project/.void', '/project/pages');

    expect(dts).toContain(
      [
        '  export interface PagePropsMap {',
        '    "/people/[username]": PageLoaderProps<typeof import("../pages/people/[username].server.ts")>;',
        '    /** @deprecated Use "/people/[username]" instead. */',
        '    "/people/:username": PagePropsMap["/people/[username]"];',
        '    "/about": Record<string, never>;',
        '  }',
      ].join('\n'),
    );
    expect(dts).toContain('  export type PageClientProps<P extends PagePath | void = void> = (');
    expect(dts.match(/export type PageClientProps</g)).toHaveLength(1);
  });

  it('leaves pages without a loader out of PageQueryMap', () => {
    const scan = makeScan({
      pages: [
        {
          ...pageRenderingDefaults,
          pattern: '/users',
          params: [],
          catchAll: false,
          componentPath: 'users/index.vue',
          serverPath: 'users/index.server.ts',
          methods: ['action'],
          componentId: 'users',
        },
        {
          ...pageRenderingDefaults,
          pattern: '/about',
          params: [],
          catchAll: false,
          componentPath: 'about.md',
          serverPath: null,
          methods: [],
          componentId: 'about',
        },
      ],
    });

    const { dts } = generateRouteTypes(scan, '/project/routes', '/project/.void', '/project/pages');

    expect(dts).toContain('  export interface PageQueryMap {}');
    expect(dts).not.toContain('PageQueryMap {\n    "/users"');
    expect(dts).not.toContain('PageQueryMap {\n    "/about"');
  });

  it('joins a .dev + .prod page pair into one PageQueryMap key', () => {
    const page = {
      ...pageRenderingDefaults,
      pattern: '/payments',
      params: [],
      catchAll: false,
    };
    const scan = makeScan({
      pages: [
        {
          ...page,
          componentPath: 'payments.dev.vue',
          serverPath: 'payments.dev.server.ts',
          methods: ['loader'],
          componentId: 'payments.dev',
          env: 'dev',
        },
        {
          ...page,
          componentPath: 'payments.prod.vue',
          serverPath: 'payments.prod.server.ts',
          methods: ['loader'],
          componentId: 'payments.prod',
          env: 'prod',
        },
      ],
    });

    const { dts } = generateRouteTypes(scan, '/project/routes', '/project/.void', '/project/pages');
    const map = dts.split('  export interface PageQueryMap {')[2];

    expect(map).toContain('    "/payments": {');
    expect(map).toContain('input: PageQueryInputFallback<SharedPageQueryInput<PageQueryInputOf<');
    expect(map).toContain('> | PageQueryOutputForPage<');
    expect(map).toContain('payments.dev.server.ts');
    expect(map).toContain('payments.prod.server.ts');
  });

  it('generates WebSocketRouteMap entries', () => {
    const scan = makeScan({
      websockets: [
        {
          pattern: '/chat/:room',
          methods: [],
          params: ['room'],
          catchAll: false,
          env: null,
          filePath: 'chat/[room].ws.ts',
          className: 'ChatRoomWs',
          bindingName: 'ChatRoomWs',
          mode: 'room',
          hasAuthGate: true,
        },
      ],
    });

    const { dts } = generateRouteTypes(scan, '/project/routes', '/project/.void');

    expect(dts).toContain('interface WebSocketRouteMap');
    expect(dts).toContain('"/chat/:room"');
    expect(dts).toContain('typeof import("../routes/chat/[room].ws.ts")');
    expect(dts).toContain('client:');
    expect(dts).toContain('server:');
    expect(dts).toContain('params: ParamsFromNames<["room"]>');
    expect(dts).toContain(
      'actions: NonNullable<(typeof import("../routes/chat/[room].ws.ts"))["default"]["actions"]>;',
    );
  });

  it('omits actions for socket routes', () => {
    const scan = makeScan({
      websockets: [
        {
          pattern: '/feed',
          methods: [],
          params: [],
          catchAll: false,
          env: null,
          filePath: 'feed.ws.ts',
          className: 'FeedWs',
          bindingName: 'FeedWs',
          mode: 'socket',
          hasAuthGate: false,
        },
      ],
    });

    const { dts } = generateRouteTypes(scan, '/project/routes', '/project/.void');
    const websocketMap = dts.split('  interface WebSocketRouteMap {')[1].split('\n  }\n}')[0];

    expect(websocketMap).toContain('params: ParamsFromNames<[]>');
    expect(websocketMap).not.toContain('actions:');
  });

  it('emits one WebSocket route key for colliding route files', () => {
    const websocket = {
      pattern: '/chat/:room',
      methods: [],
      params: ['room'],
      catchAll: false,
      env: 'dev' as const,
      filePath: 'chat/[room].dev.ws.ts',
      className: 'ChatRoomDevWs',
      bindingName: 'ChatRoomDevWs',
      mode: 'room' as const,
      hasAuthGate: true,
    };
    const scan = makeScan({
      websockets: [
        websocket,
        {
          ...websocket,
          env: 'prod',
          filePath: 'chat/[room].prod.ws.ts',
          className: 'ChatRoomProdWs',
          bindingName: 'ChatRoomProdWs',
        },
      ],
    });

    const { dts } = generateRouteTypes(scan, '/project/routes', '/project/.void');
    const websocketMap = dts.split('  interface WebSocketRouteMap {')[1].split('\n  }\n}')[0];

    expect(websocketMap.match(/"\/chat\/\[room\]": \{/g)).toHaveLength(1);
    expect(websocketMap).toContain('"/chat/:room": WebSocketRouteMap["/chat/[room]"];');
    expect(websocketMap).toContain('chat/[room].dev.ws.ts');
    expect(websocketMap).toContain('chat/[room].prod.ws.ts');
    expect(websocketMap).toMatch(/client: .*dev\.ws\.ts.* & .*prod\.ws\.ts/);
    expect(websocketMap).toMatch(/server: .*dev\.ws\.ts.* \| .*prod\.ws\.ts/);
    expect(websocketMap).toMatch(/actions: .*dev\.ws\.ts.* \| .*prod\.ws\.ts/);
  });

  it('skips pages without action in PageActionMap', () => {
    const scan = makeScan({
      pages: [
        {
          ...pageRenderingDefaults,
          pattern: '/about',
          params: [],
          catchAll: false,
          componentPath: 'about.vue',
          serverPath: 'about.server.ts',
          methods: ['loader'],
          componentId: 'about',
        },
      ],
    });

    const { dts } = generateRouteTypes(scan, '/project/routes', '/project/.void', '/project/pages');

    expect(dts).toContain('export interface PageActionMap {}');
    expect(dts).toContain('"/about": never;');
    expect(dts.split('  interface PageActionMap {')[1] ?? '').not.toContain('"/about"');
  });

  it('generates PageActionMap with named actions', () => {
    const scan = makeScan({
      pages: [
        {
          ...pageRenderingDefaults,
          pattern: '/users',
          params: [],
          catchAll: false,
          componentPath: 'users/index.vue',
          serverPath: 'users/index.server.ts',
          methods: ['loader', 'actions'],
          componentId: 'users',
        },
      ],
    });

    const { dts } = generateRouteTypes(scan, '/project/routes', '/project/.void', '/project/pages');

    expect(dts).toContain('interface PageActionMap');
    expect(dts).toContain('"/users"');
    expect(dts).toContain('[K in keyof');
    expect(dts).toContain('["actions"]');
    expect(dts).toContain('ParseActionUrl<U>["action"]');
    // A named-actions shape must not add the untyped fallback to a bare-URL body.
    expect(dts).toContain(
      'type PageActionBody<P> = [Extract<P, { body: unknown }>] extends [never]',
    );
  });

  it('errors when both action and actions are present', () => {
    const scan = makeScan({
      pages: [
        {
          ...pageRenderingDefaults,
          pattern: '/users',
          params: [],
          catchAll: false,
          componentPath: 'users/index.vue',
          serverPath: 'users/index.server.ts',
          methods: ['loader', 'action', 'actions'],
          componentId: 'users',
        },
      ],
    });

    expect(() =>
      generateRouteTypes(scan, '/project/routes', '/project/.void', '/project/pages'),
    ).toThrow(/both.*action.*actions/i);
  });

  it('omits PageActionMap when pagesDir is not provided', () => {
    const scan = makeScan({
      pages: [
        {
          ...pageRenderingDefaults,
          pattern: '/users',
          params: [],
          catchAll: false,
          componentPath: 'users/index.vue',
          serverPath: 'users/index.server.ts',
          methods: ['loader', 'action'],
          componentId: 'users',
        },
      ],
    });

    const { dts } = generateRouteTypes(scan, '/project/routes', '/project/.void');

    expect(dts).toContain('export interface PageActionMap {}');
    expect(dts).toContain('"/users": never;');
    expect(dts).not.toContain('  interface PageActionMap {');
  });

  it('generates URL patterns for pages, API and WebSocket routes without importing page components', () => {
    const scan = makeScan({
      routes: [
        {
          pattern: '/api/users/:id',
          methods: ['POST'],
          params: ['id'],
          catchAll: false,
          env: null,
          filePath: 'api/users/[id].ts',
        },
      ],
      pages: [
        {
          ...pageRenderingDefaults,
          pattern: '/about',
          params: [],
          catchAll: false,
          componentPath: 'about.vue',
          serverPath: null,
          methods: [],
          componentId: 'about',
        },
        {
          ...pageRenderingDefaults,
          pattern: '/files/:path{.+}',
          params: ['path'],
          catchAll: true,
          componentPath: 'files/[...path].vue',
          serverPath: null,
          methods: [],
          componentId: 'files/[...path]',
        },
        {
          ...pageRenderingDefaults,
          pattern: '/files/*',
          params: [],
          catchAll: true,
          componentPath: 'files/[...].vue',
          serverPath: null,
          methods: [],
          componentId: 'files/[...]',
        },
      ],
      websockets: [
        {
          pattern: '/chat/:room',
          params: ['room'],
          methods: [],
          catchAll: false,
          env: null,
          filePath: 'chat/[room].ws.ts',
          bindingName: 'CHAT_ROOM',
          className: 'ChatRoom',
          mode: 'room',
          hasAuthGate: false,
        },
      ],
    });
    const { dts } = generateRouteTypes(scan, '/project/routes', '/project/.void');
    const pathMap = dts.split('  export interface RoutePathMap {')[1].split('  }')[0];
    expect(pathMap).toContain('"/api/users/[id]": "id";');
    expect(pathMap).toContain('"/api/users/:id": RoutePathMap["/api/users/[id]"];');
    expect(pathMap).toContain('"/about": never;');
    expect(pathMap).toContain('"/files/[...path]": "path";');
    expect(pathMap).toContain('"/files/:path{.+}": RoutePathMap["/files/[...path]"];');
    expect(pathMap).toContain('"/files/[...]": "*";');
    expect(pathMap).toContain('"/files/*": RoutePathMap["/files/[...]"];');
    expect(pathMap).toContain('"/chat/[room]": "room";');
    expect(pathMap).toContain('"/chat/:room": RoutePathMap["/chat/[room]"];');
    expect(dts).not.toContain('import("../pages/');
  });

  it('deduplicates URL patterns shared by environments and page/API routes', () => {
    const source: PageDefinition = {
      ...pageRenderingDefaults,
      pattern: '/users/:id',
      params: ['id'],
      catchAll: false,
      componentPath: 'users/[id].dev.vue',
      serverPath: null,
      methods: [],
      componentId: 'users/[id].dev',
      env: 'dev',
    };
    const scan = makeScan({
      routes: [
        {
          pattern: source.pattern,
          params: ['id'],
          catchAll: false,
          methods: ['POST'],
          env: null,
          filePath: 'users/[id].ts',
        },
      ],
      pages: [source, { ...source, env: 'prod', componentPath: 'users/[id].prod.vue' }],
    });
    const { dts } = generateRouteTypes(scan, '/project/routes', '/project/.void');
    const pathMap = dts.split('  export interface RoutePathMap {')[1].split('  }')[0];
    expect(pathMap.match(/"\/users\/:id":/g)).toHaveLength(1);
    expect(pathMap).toContain('"/users/[id]": "id";');
    expect(pathMap).toContain('"/users/:id": RoutePathMap["/users/[id]"];');
  });
});
