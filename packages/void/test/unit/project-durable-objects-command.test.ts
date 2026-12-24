import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { savePlatformConnection } from '../../src/cli/platform-registry.ts';
import { runProjectDurableObjectsCommand } from '../../src/cli/project-durable-objects.ts';
import { parseProjectArgs } from '../helpers/cli-args.ts';
import { withPlatformDiscovery } from '../helpers/platform-discovery.ts';

const roots: Array<string> = [];
const HOUR = 3_600_000;
const ago = (ms: number) =>
  new Date(Date.now() - ms).toISOString().replace('T', ' ').replace('Z', '');

let root: string;
let printed: Array<string>;
let api: ReturnType<
  typeof vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>
>;

const classes = {
  limit: 32,
  classes: [
    { className: 'ChatWs', inUse: true, lastDeployedAt: ago(2 * HOUR), rollbackTargets: 0 },
    {
      className: 'VoidLiveStreamDurableObject',
      inUse: true,
      lastDeployedAt: ago(2 * HOUR),
      rollbackTargets: 1,
    },
    {
      className: 'CartDurableObject',
      inUse: false,
      lastDeployedAt: null,
      rollbackTargets: 0,
    },
    {
      className: 'LobbyWs',
      inUse: false,
      lastDeployedAt: ago(49 * HOUR),
      rollbackTargets: 2,
    },
  ],
};
const review = {
  className: 'LobbyWs',
  storesData: true,
  rollbackDeployments: [
    { id: 'dpl_newer', deployedAt: ago(49 * HOUR) },
    { id: 'dpl_older', deployedAt: ago(121 * HOUR) },
  ],
  confirmation: 'reviewed',
};
const deleted = {
  className: 'LobbyWs',
  storage: 'deleted',
  retiredDeployments: ['dpl_newer', 'dpl_older'],
  remaining: 3,
  limit: 32,
};

const respond = async (input: string | URL | Request, init?: RequestInit): Promise<Response> =>
  Response.json(
    init?.method === 'DELETE' ? deleted : String(input).endsWith('/deletion') ? review : classes,
  );
const refusal = (error: string, message: string, status = 409) =>
  Response.json({ error, message }, { status });

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'void-project-durable-objects-'));
  roots.push(root);
  vi.stubEnv('VOID_PLATFORM_REGISTRY_DIR', join(root, 'registry'));
  vi.stubEnv('VOID_TOKEN', 'test-token');
  vi.stubEnv('VOID_API_URL', 'https://api.example.test');
  savePlatformConnection({
    accountId: null,
    apiUrl: 'https://api.example.test',
    applicationDomain: 'apps.example.test',
    displayName: 'Test platform',
    installationId: null,
    kind: 'connected',
    proxyUrl: 'https://proxy.example.test',
  });
  await mkdir(join(root, '.void'));
  await writeFile(
    join(root, '.void', 'project.json'),
    JSON.stringify({
      platform: 'void',
      platformUrl: 'https://api.example.test',
      projectId: 'project_1',
      slug: 'room-app',
    }),
  );
  printed = [];
  const print = (chunk: unknown) => {
    printed.push(stripVTControlCharacters(String(chunk)));
    return true;
  };
  vi.spyOn(console, 'log').mockImplementation((line = '') => void print(`${line}\n`));
  vi.spyOn(process.stdout, 'write').mockImplementation(print);
  api = vi.fn(respond);
  vi.stubGlobal('fetch', withPlatformDiscovery(api));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

function run(
  argv: ReadonlyArray<string>,
  deps?: Parameters<typeof runProjectDurableObjectsCommand>[2],
): Promise<void> {
  const args = parseProjectArgs(['durable-objects', ...argv]);
  if (args.subcommand !== 'durable-objects') {
    throw new Error('Expected a durable-objects command.');
  }
  return runProjectDurableObjectsCommand(root, args, deps);
}
const output = () => printed.join('');
const deletions = () => api.mock.calls.filter(([, init]) => init?.method === 'DELETE');

describe('void project durable-objects list', () => {
  it('shows what is unused, since when, and what deleting it gives up', async () => {
    await run(['list']);
    // Commands are blue in color and in backticks without it.
    expect(output().replaceAll('`', '')).toBe(`
  class                         from               status   last deployed   rollback targets
● ChatWs                        WebSocket route    in use   2 hours ago
● VoidLiveStreamDurableObject   void/live          in use   2 hours ago
○ CartDurableObject             durable-objects/   unused   never           none
○ LobbyWs                       WebSocket route    unused   2 days ago      2 deployments

  room-app uses 4 of 32 classes. Unused classes keep their data until you delete them.
→ To delete one for good, run void project durable-objects delete <class>.

`);
  });

  it('prints the platform response with --json', async () => {
    await run(['list', '--json']);
    expect(JSON.parse(output())).toEqual(classes);
  });

  it.each([['list'], ['delete', 'LobbyWs'], ['delete', 'LobbyWs', '--yes']])(
    'says so when the platform is too old for %s %s %s',
    async (...argv) => {
      api.mockImplementation(async () => new Response('404 Not Found', { status: 404 }));
      await expect(run(argv, { interactive: true })).rejects.toThrow(
        'project: This Void platform cannot list or delete Durable Object classes yet. Ask its administrator to upgrade',
      );
    },
  );
});

describe('void project durable-objects delete', () => {
  it('names the data and deployments it gives up, then deletes once the name is typed', async () => {
    const confirmName = vi.fn(async (className: string) => {
      expect(deletions()).toEqual([]);
      return className;
    });
    await run(['delete', 'LobbyWs'], { interactive: true, confirmName });
    expect(confirmName).toHaveBeenCalledExactlyOnceWith('LobbyWs');
    expect(output()).toContain('Deleting LobbyWs from room-app will permanently remove');
    expect(output()).toContain('All data its WebSocket rooms saved');
    expect(output()).toMatch(
      /Rollback to 2 deployments that use it:.*\n.*dpl_newer {3}2 days ago.*\n.*dpl_older {3}5 days ago/,
    );
    expect(deletions().map(([url]) => String(url))).toEqual([
      'https://api.example.test/projects/project_1/durable-objects/LobbyWs?confirmation=reviewed',
    ]);
    expect(output()).toContain('✓ Deleted LobbyWs. room-app now uses 3 of 32 classes.');
  });

  it.each([null, 'lobbyws'])('deletes nothing when %j is typed', async (typed) => {
    await run(['delete', 'LobbyWs'], { interactive: true, confirmName: async () => typed });
    expect(deletions()).toEqual([]);
    expect(output()).not.toContain('Deleted');
  });

  it('needs --yes without a terminal', async () => {
    const message =
      "project: Deleting LobbyWs can't be undone. Pass --yes to delete it without a prompt.";
    await expect(run(['delete', 'LobbyWs'], { interactive: false })).rejects.toThrow(message);
    await expect(run(['delete', 'LobbyWs', '--json'], { interactive: true })).rejects.toThrow(
      message,
    );
    expect(api).not.toHaveBeenCalled();

    await run(['delete', 'LobbyWs', '--yes', '--json'], { interactive: false });
    expect(JSON.parse(output())).toEqual(deleted);
  });

  it('says why a class cannot be deleted before asking to confirm', async () => {
    const message =
      'ChatWs is used by the live deployment. Remove it from the app and deploy, then delete it.';
    api.mockImplementation(async () => refusal('durable_object_class_in_use', message));
    const confirmName = vi.fn();
    await expect(
      run(['delete', 'ChatWs'], { interactive: true, confirmName }),
    ).rejects.toMatchObject({
      code: 'durable_object_class_in_use',
      message: `project: ${message}`,
    });
    expect(confirmName).not.toHaveBeenCalled();
    expect(deletions()).toEqual([]);
  });

  /** The platform refuses the first delete because the class changed, then shows `next`. */
  function changeOnce(first: object, next: object) {
    let changed = false;
    api.mockImplementation(async (input, init) => {
      if (init?.method !== 'DELETE') {
        return String(input).endsWith('/deletion')
          ? Response.json(changed ? next : first)
          : Response.json(classes);
      }
      if (!changed) {
        changed = true;
        return refusal('durable_object_deletion_changed', 'Nothing was deleted.');
      }
      return Response.json(deleted);
    });
  }

  it('asks again, showing what changed, when the reviewed storage was replaced', async () => {
    changeOnce(review, {
      ...review,
      rollbackDeployments: [{ id: 'dpl_unseen', deployedAt: ago(HOUR) }],
      confirmation: 'replacement',
    });
    const confirmName = vi.fn(async (className: string) => {
      if (confirmName.mock.calls.length === 2) {
        expect(output()).toContain('Nothing was deleted yet');
        expect(output()).toContain('dpl_unseen');
      }
      return className;
    });
    await run(['delete', 'LobbyWs'], { interactive: true, confirmName });
    expect(confirmName).toHaveBeenCalledTimes(2);
    expect(deletions().map(([url]) => String(url).split('confirmation=')[1])).toEqual([
      'reviewed',
      'replacement',
    ]);
  });

  it('asks nothing for a class that was never created, unless it gets data meanwhile', async () => {
    const empty = { ...review, storesData: false, rollbackDeployments: [], confirmation: 'empty' };
    api.mockImplementation(async (input, init) =>
      init?.method === 'DELETE' ? Response.json(deleted) : Response.json(empty),
    );
    const confirmName = vi.fn(async (): Promise<string | null> => null);
    await run(['delete', 'LobbyWs'], { interactive: true, confirmName });
    expect(confirmName).not.toHaveBeenCalled();
    expect(deletions()).toHaveLength(1);

    api.mockClear();
    changeOnce(empty, review);
    await run(['delete', 'LobbyWs'], { interactive: true, confirmName });
    expect(confirmName).toHaveBeenCalledOnce();
    expect(deletions()).toHaveLength(1);
  });

  it('stops with --yes when the class changed, instead of deleting something else', async () => {
    changeOnce(review, { ...review, confirmation: 'replacement' });
    await expect(run(['delete', 'LobbyWs', '--yes'])).rejects.toMatchObject({
      code: 'durable_object_deletion_changed',
    });
    expect(deletions()).toHaveLength(1);
  });

  it('fails when the deletion was canceled, and never says the data is gone', async () => {
    api.mockImplementation(async (input, init) =>
      init?.method === 'DELETE'
        ? refusal('durable_object_deletion_canceled', 'The data was kept.')
        : respond(input, init),
    );
    await expect(run(['delete', 'LobbyWs', '--yes'])).rejects.toMatchObject({
      code: 'durable_object_deletion_canceled',
      message: 'project: The data was kept.',
    });
    expect(output()).not.toContain('Deleted');
  });

  it('says when the data is still waiting to be deleted', async () => {
    api.mockImplementation(async (input, init) =>
      init?.method === 'DELETE'
        ? Response.json({ ...deleted, storage: 'pending' })
        : respond(input, init),
    );
    await run(['delete', 'LobbyWs', '--yes']);
    expect(output().replaceAll(/\s*\n[│\s]*/g, ' ')).toContain(
      'the platform tries again every hour until the data is gone',
    );
  });
});
