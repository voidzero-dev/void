import { describe, expect, it, vi } from 'vite-plus/test';

vi.mock('../../src/log', () => ({ voidWarn: vi.fn() }));

import { voidWarn } from '../../src/log.ts';
import { appCallGate, appCallTargets } from '../../src/router/app-callers.ts';

describe('appCallTargets', () => {
  it('leaves out an app whose project is unset', () => {
    expect(
      appCallTargets({
        apps: { inbox: { project: 'inbox-prod' }, archive: { project: undefined } },
      }),
    ).toEqual({ inbox: { project: 'inbox-prod' } });
  });
});

describe('appCallGate', () => {
  const callers = { dashboard: 'dashboard-prod', feeds: 'feed-importer' };

  it('lists the routes in router order with the names each grants, up to the last grant', () => {
    expect(
      appCallGate(
        { callers },
        [
          { pattern: '/api/items/secret', methods: ['GET'], filePath: 'api/items/secret.ts' },
          {
            pattern: '/api/items/:id',
            methods: ['GET', 'POST'],
            filePath: 'api/items/[id].ts',
            allowApps: ['dashboard', 'dashboard'],
          },
          {
            pattern: '/files/:path{.+}',
            methods: [],
            filePath: 'files/[...path].ts',
            allowApps: ['feeds'],
          },
          { pattern: '/:rest{.+}', methods: ['GET'], filePath: '[...rest].ts' },
        ],
        { auth: false },
      ),
    ).toEqual({
      callers: { dashboard: { project: 'dashboard-prod' }, feeds: { project: 'feed-importer' } },
      appCallRoutes: [
        { pattern: '/api/items/secret', methods: ['GET'], apps: [] },
        { pattern: '/api/items/:id', methods: ['GET', 'POST'], apps: ['dashboard'] },
        { pattern: '/files/:path{.+}', apps: ['feeds'] },
      ],
    });
  });

  it('puts the auth routes first, since Better Auth answers them ahead of every route file', () => {
    const gate = appCallGate(
      { callers },
      [
        {
          pattern: '/api/:path{.+}',
          methods: ['POST'],
          filePath: 'api/[...path].ts',
          allowApps: ['dashboard'],
        },
      ],
      { auth: true },
    );
    expect(gate?.appCallRoutes.map(({ pattern }) => pattern)).toEqual([
      '/api/auth',
      '/api/auth/',
      '/api/auth/:path{.+}',
      '/api/:path{.+}',
    ]);
  });

  it('is undefined without callers, and lists no routes when none grants a name', () => {
    const routes = [{ pattern: '/api/ping', methods: ['GET'], filePath: 'api/ping.ts' }];
    expect(appCallGate({}, routes, { auth: false })).toBeUndefined();
    expect(
      appCallGate({ callers: { dashboard: undefined } }, routes, { auth: false }),
    ).toBeUndefined();
    expect(appCallGate({ callers }, routes, { auth: true })?.appCallRoutes).toEqual([]);
  });

  it('warns once about a name callers no longer lists, however often routes are rescanned', () => {
    const routes = [
      { pattern: '/api/ping', methods: ['GET'], filePath: 'api/ping.ts', allowApps: ['revoked'] },
    ];
    expect(appCallGate({}, routes, { auth: false })).toBeUndefined();
    expect(appCallGate({ callers }, routes, { auth: false })?.appCallRoutes).toEqual([]);
    expect(vi.mocked(voidWarn).mock.calls).toEqual([
      [
        "routes: allowApps in 'api/ping.ts' lists 'revoked', which callers in void.config.ts gives no project, so that app can't call it. Add 'revoked' to callers to accept its calls, or remove it from allowApps.",
      ],
    ]);
  });
});
