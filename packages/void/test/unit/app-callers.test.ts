import { describe, expect, it, vi } from 'vite-plus/test';

vi.mock('../../src/log', () => ({ voidWarn: vi.fn() }));

import { voidWarn } from '../../src/log.ts';
import { appCallRoutes, appCallTargets } from '../../src/router/app-callers.ts';

describe('appCallTargets', () => {
  it('leaves out an app whose project is unset', () => {
    expect(
      appCallTargets({
        apps: { inbox: { project: 'inbox-prod' }, archive: { project: undefined } },
      }),
    ).toEqual({ inbox: { project: 'inbox-prod' } });
  });
});

describe('appCallRoutes', () => {
  it('lists each caller once per pattern, including callers no route accepts yet', () => {
    expect(
      appCallRoutes({ callers: { dashboard: 'dashboard-prod', feeds: 'feed-importer' } }, [
        { pattern: '/api/inbox', filePath: 'api/inbox.dev.ts', allowApps: ['dashboard'] },
        { pattern: '/api/inbox', filePath: 'api/inbox.prod.ts', allowApps: ['dashboard'] },
        { pattern: '/api/private', filePath: 'api/private.ts' },
      ]),
    ).toEqual({
      dashboard: { project: 'dashboard-prod', routes: ['/api/inbox'] },
      feeds: { project: 'feed-importer', routes: [] },
    });
  });

  it('warns once about a name callers no longer lists, however often routes are rescanned', () => {
    const routes = [{ pattern: '/api/ping', filePath: 'api/ping.ts', allowApps: ['revoked'] }];
    expect(appCallRoutes({}, routes)).toEqual({});
    expect(appCallRoutes({}, routes)).toEqual({});
    expect(vi.mocked(voidWarn).mock.calls).toEqual([
      [
        "routes: allowApps in 'api/ping.ts' lists 'revoked', which callers in void.config.ts gives no project, so that app can't call it. Add 'revoked' to callers to accept its calls, or remove it from allowApps.",
      ],
    ]);
  });
});
