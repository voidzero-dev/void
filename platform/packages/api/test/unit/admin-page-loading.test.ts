import { Hono } from 'hono';
import { expect, it, vi } from 'vite-plus/test';
import { adminComponents, adminLayoutTree, matchAdminRoute } from '../../src/admin/react/pages.ts';
import { renderAdminPage } from '../../src/admin/react/server.ts';
import type { ApiEnv } from '../../src/env.ts';

const { loaded } = vi.hoisted(() => ({ loaded: [] as Array<string> }));

vi.mock('../../src/admin/react/AdminProviders.tsx', () => {
  loaded.push('layout');
  return { AdminProviders: () => null };
});

vi.mock('../../src/admin/react/views/DashboardPage.tsx', () => {
  loaded.push('dashboard');
  return { DashboardPage: () => null };
});

// Top-level imports: a cold import of the admin graph is slow under a loaded test run and
// must not count toward the test timeout. vi.mock is hoisted, so the views stay unloaded.
it('loads only requested views and skips them for page-protocol responses', async () => {
  expect(loaded).toEqual([]);
  expect(adminLayoutTree.dashboard).toEqual(['adminLayout']);
  expect(matchAdminRoute('/admin/')).toBe('dashboard');

  const app = new Hono<ApiEnv>().get('/admin/', (context) =>
    renderAdminPage(context, 'dashboard', 'Dashboard', { platformName: 'Test' }),
  );
  const response = await app.request('/admin/', { headers: { 'X-Void-Pages': 'true' } });

  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    component: 'dashboard',
    props: { platformName: 'Test' },
  });
  expect(loaded).toEqual([]);

  const dashboard = await adminComponents.dashboard();
  expect(typeof dashboard.default).toBe('function');
  expect((await adminComponents.dashboard()).default).toBe(dashboard.default);
  expect(loaded).toEqual(['dashboard']);

  expect(typeof (await adminComponents.adminLayout()).default).toBe('function');
  expect(loaded).toEqual(['dashboard', 'layout']);
});
