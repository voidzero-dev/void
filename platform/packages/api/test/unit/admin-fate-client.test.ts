import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { FateClient, view } from 'react-fate';
import { expect, it, vi } from 'vite-plus/test';
import { createAdminFateClient } from '../../src/admin/fate/client.ts';
import type { AdminFateClient, AdminDeploymentDetail } from '../../src/admin/fate/client.ts';
import {
  DeploymentLogSettingsView,
  healthRequest,
  loadSuggestions,
  pageMode,
  usersPageRequest,
  UsersPageView,
  UserSuggestionsView,
} from '../../src/admin/fate/views.ts';
import { prefetchAdminData } from '../../src/admin/react/prefetch.ts';
import { SystemStatusCard } from '../../src/admin/react/views/SystemStatusCard.tsx';

function write(client: AdminFateClient, type: string, data: Record<string, unknown>) {
  client.write(type, data, new Set(Object.keys(data)));
}

function directoryFetch() {
  return vi.fn<typeof globalThis.fetch>(async (_input, init) => {
    const { operations } = JSON.parse(String(init?.body)) as {
      operations: Array<{ id: string; args: { path: string } }>;
    };
    return Response.json({
      version: 4,
      results: operations.map(({ id, args }) => ({
        id,
        ok: true,
        data: {
          id: args.path,
          users: [{ id: 'u1', login: 'test' }],
          search: '',
          page: 1,
          totalPages: 1,
          tz: 'UTC',
        },
      })),
    });
  });
}

it('reuses fresh directory reads per URL and session and refreshes stale data', async () => {
  const fetch = directoryFetch();
  const create = () =>
    createAdminFateClient({
      url: 'http://localhost/admin/fate',
      requestMode: 'stale-while-revalidate',
      fetch,
    });
  const client = create();
  const read = (path: string, session = client) =>
    session.request(usersPageRequest(path), { mode: pageMode.directory });
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  try {
    await read('/admin/users');
    await prefetchAdminData(client, new URL('https://example.com/admin/users?page=2#users'));
    await read('/admin/users?page=2');
    await read('/admin/users', create());
    clock.mockReturnValue(now + 29_000);
    await read('/admin/users');
    expect(fetch).toHaveBeenCalledTimes(3);
    clock.mockReturnValue(now + 31_000);
    await read('/admin/users');
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(4));
  } finally {
    clock.mockRestore();
  }
});

it('releases typeahead results without displacing a recently visited page', async () => {
  const client = createAdminFateClient({
    url: 'http://localhost/admin/fate',
    fetch: directoryFetch(),
  });
  const page = usersPageRequest('/admin/users');
  const visit = client.retain(page);
  const { usersPage } = await client.request(page);
  visit.dispose();

  for (let i = 0; i < 12; ++i) {
    const suggestions = await loadSuggestions(client, 'users', '/admin/users?search=user' + i);
    expect(suggestions[0]?.label).toBe('test');
  }
  const first = client.ref('AdminUsersPage', '/admin/users?search=user0', UserSuggestionsView);
  expect(client.peekView(UserSuggestionsView, first)).toBeUndefined();
  expect(client.peekView(UsersPageView, usersPage!)?.data.suggestions[0]?.label).toBe('test');
});

it('skips admin actions and settings during prefetch', () => {
  const fetch = vi.fn<typeof globalThis.fetch>();
  const client = createAdminFateClient({ url: 'http://localhost/admin/fate', fetch });
  for (const path of [
    'logout',
    'login',
    'config/auth',
    'zero-trust?check=1',
    'config/plans/apply',
    'projects/a/owner/preview',
  ]) {
    expect(
      prefetchAdminData(client, new URL('/admin/' + path, 'http://localhost')),
    ).toBeUndefined();
  }
  expect(fetch).not.toHaveBeenCalled();
});

it('renders cached health on the first render without a loading flash or another request', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async (_input, init) => {
    const { operations } = JSON.parse(String(init?.body)) as { operations: Array<{ id: string }> };
    return Response.json({
      version: 4,
      results: operations.map(({ id }: { id: string }) => ({
        id,
        ok: true,
        data: {
          id: 'health',
          allOk: true,
          checks: [{ name: 'api', ok: true, latencyMs: 1 }],
          checkedAt: Date.now(),
        },
      })),
    });
  });
  const client = createAdminFateClient({
    url: 'http://localhost/admin/fate',
    requestMode: 'stale-while-revalidate',
    fetch,
  });
  await client.request(healthRequest);
  const props = { client, children: createElement(SystemStatusCard, { checkNames: ['api'] }) };
  const markup = renderToStaticMarkup(createElement(FateClient, props));
  expect(markup).toContain('data-state="healthy"');
  expect(markup).not.toContain('data-state="loading"');
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('keeps log controls per deployment through server writes and hydration, within one client session', async () => {
  const create = () => createAdminFateClient({ url: 'http://localhost/admin/fate' });
  const client = create();
  const id = '/admin/deployments/first';
  write(client, 'AdminDeploymentDetail', { id, manifest: null });
  const ref = client.ref('AdminDeploymentDetail', id, DeploymentLogSettingsView);
  expect(client.peekView(DeploymentLogSettingsView, ref)?.data).toMatchObject({
    logRange: '1h',
    logLimit: 100,
    logFilter: '',
  });
  await expect(async () =>
    client.mutations.deploymentLogs.configure({ input: { id, logLimit: 501 } }),
  ).rejects.toThrow('Invalid runtime log settings.');
  await client.mutations.deploymentLogs.configure({
    input: { id, logRange: '24h', logLimit: 200, logFilter: 'error' },
  });
  await client.mutations.deploymentLogs.configure({ input: { id, logFilter: 'warn' } });
  expect(client.peekView(DeploymentLogSettingsView, ref)?.data).toMatchObject({
    logRange: '24h',
    logLimit: 200,
    logFilter: 'warn',
  });
  await client.mutations.deploymentLogs.configure({ input: { id, logFilter: 'error' } });
  write(client, 'AdminDeploymentDetail', { id, manifest: { bindings: { kv: ['CACHE'] } } });
  expect(client.peekView(DeploymentLogSettingsView, ref)?.data).toMatchObject({
    logRange: '24h',
    logLimit: 200,
    logFilter: 'error',
  });
  write(client, 'AdminDeploymentDetail', { id: '/admin/deployments/second' });
  const second = client.ref(
    'AdminDeploymentDetail',
    '/admin/deployments/second',
    DeploymentLogSettingsView,
  );
  expect(client.peekView(DeploymentLogSettingsView, second)?.data.logRange).toBe('1h');
  const hydrated = create();
  hydrated.hydrate(client.dehydrate());
  expect(
    hydrated.peekView(
      DeploymentLogSettingsView,
      hydrated.ref('AdminDeploymentDetail', id, DeploymentLogSettingsView),
    )?.data.logFilter,
  ).toBe('error');
  const newSession = create();
  write(newSession, 'AdminDeploymentDetail', { id });
  expect(
    newSession.peekView(
      DeploymentLogSettingsView,
      newSession.ref('AdminDeploymentDetail', id, DeploymentLogSettingsView),
    )?.data.logFilter,
  ).toBe('');
});

it('shares memo results across views and recomputes them only when their data changes', async () => {
  const client = createAdminFateClient({ url: 'http://localhost/admin/fate' });
  const id = '/admin/deployments/one';
  const ManifestView = view<AdminDeploymentDetail>()({ manifestJson: true });
  write(client, 'AdminDeploymentDetail', { id, manifest: { bindings: { kv: ['CACHE'] } } });
  const ref = client.ref('AdminDeploymentDetail', id, ManifestView);
  expect(client.peekView(ManifestView, ref)?.data.manifestJson).toBe(
    JSON.stringify({ bindings: { kv: ['CACHE'] } }, null, 2),
  );
  const usersId = '/admin/users';
  write(client, 'AdminUsersPage', {
    id: usersId,
    users: [{ id: 'user', login: 'alice', email: 'alice@example.com' }],
  });
  const users = client.ref('AdminUsersPage', usersId, UserSuggestionsView);
  const suggestions = client.peekView(UserSuggestionsView, users)!.data.suggestions;
  expect(suggestions).toEqual([
    { id: 'user', label: 'alice', description: 'alice@example.com · user' },
  ]);
  expect((await client.readView(UserSuggestionsView, users)).data.suggestions).toBe(suggestions);
  write(client, 'AdminUsersPage', { id: usersId, tz: 'UTC' });
  expect(client.peekView(UserSuggestionsView, users)!.data.suggestions).toBe(suggestions);
  write(client, 'AdminUsersPage', {
    id: usersId,
    users: [{ id: 'user', login: 'updated', email: null }],
  });
  expect(client.peekView(UserSuggestionsView, users)!.data.suggestions[0]?.label).toBe('updated');
});
