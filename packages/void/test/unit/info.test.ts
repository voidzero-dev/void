import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { pathExists } from '../../../../test/path-exists.ts';
import { parseCliArgs } from '../../src/cli/cli-run.ts';
import { voidCommand } from '../../src/cli/commands.ts';
import { formatProjectInfo, getProjectInfo, runInfoCommand } from '../../src/cli/info.ts';

const roots: Array<string> = [];
async function project(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'void-info-'));
  roots.push(root);
  return root;
}
async function write(root: string, path: string, source: string): Promise<void> {
  await mkdir(join(root, path, '..'), { recursive: true });
  await writeFile(join(root, path), source);
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    roots.splice(0).map(async (root) => {
      await rm(root, { recursive: true, force: true });
    }),
  );
});

describe('void info', () => {
  it('parses JSON output and rejects unknown flags or positional arguments', () => {
    const parseInfoArgs = (args: Array<string>) =>
      parseCliArgs(voidCommand, ['info', ...args]).values;
    expect(parseInfoArgs([])).toEqual({});
    expect(parseInfoArgs(['--json'])).toEqual({ json: true });
    expect(() => parseInfoArgs(['--remote'])).toThrow("info: Unknown option '--remote'.");
    expect(() => parseInfoArgs(['another-project'])).toThrow(
      "info: Unexpected argument 'another-project'.",
    );
  });

  it('reports exact inferred identities with copyable pin instructions without writing files', async () => {
    const root = await project();
    await write(root, 'routes/chat/[room].ws.ts', 'export default defineRoom({ messages: {} });');
    await write(root, 'routes/events.ws.ts', 'export default defineWebSocket({});');
    await write(
      root,
      'durable-objects/counter-store.ts',
      'export default defineDurableState({ initialState: { count: 0 } });',
    );
    const files = await readdir(root);
    const info = getProjectInfo(root);
    expect(info.resources).toEqual([
      {
        file: 'durable-objects/counter-store.ts',
        definition: 'defineDurableState',
        name: 'counter-store',
        nameSource: 'inferred',
        className: 'CounterStoreDurableObject',
        bindingName: 'COUNTER_STORE',
      },
      {
        file: 'routes/chat/[room].ws.ts',
        definition: 'defineRoom',
        name: 'chat-room',
        nameSource: 'inferred',
        className: 'ChatRoomWs',
        bindingName: 'ChatRoomWs',
        route: '/chat/:room',
      },
      {
        file: 'routes/events.ws.ts',
        definition: 'defineWebSocket',
        name: 'events',
        nameSource: 'inferred',
        className: 'EventsWs',
        bindingName: 'EventsWs',
        route: '/events',
      },
    ]);
    const output = formatProjectInfo(info);
    expect(output).toContain('Inferred name: chat-room');
    expect(output).toContain(
      "To preserve this resource when moving its code, add this to 'defineRoom':",
    );
    expect(output).toContain('name: "chat-room",');
    expect(output).toContain("add this to 'defineDurableState':");
    expect(output).toContain("add this to 'defineWebSocket':");
    expect(await readdir(root)).toEqual(files);
    expect(await pathExists(join(root, '.void'))).toBe(false);
  });

  it('lists every way in for other apps with the file that opens it', async () => {
    const root = await project();
    await write(root, 'void.json', JSON.stringify({ callers: { 'front-door': 'front-door' } }));
    await write(
      root,
      'routes/computers/[computer].ws.ts',
      "import { defineRoom } from 'void/ws';\nexport const allowApps = ['front-door'];\nexport default defineRoom({ messages: {} });",
    );
    await write(
      root,
      'routes/api/github.ts',
      "export const allowApps = ['front-door'];\nexport const POST = () => new Response();",
    );
    await write(root, 'routes/api/private.ts', 'export const GET = () => new Response();');
    const info = getProjectInfo(root);
    expect(formatProjectInfo(info)).toContain(`Called by
  front-door
  WebSocket  /computers/[computer]  routes/computers/[computer].ws.ts
  POST       /api/github            routes/api/github.ts`);
    expect(info.calledBy).toHaveLength(2);
  });

  it('prints only JSON when allowApps still names an app that callers dropped', async () => {
    const root = await project();
    await write(root, 'void.json', JSON.stringify({ callers: { 'front-door': 'front-door' } }));
    await write(
      root,
      'routes/api/github.ts',
      "export const allowApps = ['front-door', 'retired'];\nexport const POST = () => new Response();",
    );
    const printed: Array<string> = [];
    for (const method of ['log', 'warn', 'info', 'error'] as const) {
      vi.spyOn(console, method).mockImplementation((...args) => void printed.push(args.join(' ')));
    }
    await runInfoCommand(root, { json: true });
    vi.restoreAllMocks();
    expect(printed).toHaveLength(1);
    expect((JSON.parse(printed[0]) as { calledBy: Array<{ app: string }> }).calledBy).toMatchObject(
      [{ app: 'front-door' }],
    );
  });

  it('preserves an inferred numeric-leading Workflow name when pinned and moved', async () => {
    const root = await project();
    const source = (options: string) => `import { defineWorkflowEntrypoint } from 'void/workflows';
export default defineWorkflowEntrypoint({ ${options} class: Report });`;
    await write(root, 'workflows/2026-report.ts', source(''));
    const info = getProjectInfo(root);
    const [initial] = info.resources;
    expect(initial).toMatchObject({
      name: '2026-report',
      className: 'Workflow2026Report',
      bindingName: 'WORKFLOW_2026_REPORT',
    });
    expect(formatProjectInfo(info)).toContain("add this to 'defineWorkflowEntrypoint':");
    await rm(join(root, 'workflows/2026-report.ts'));
    await write(
      root,
      'workflows/archive/report.ts',
      source(`name: ${JSON.stringify(initial.name)},`),
    );
    expect(getProjectInfo(root).resources).toEqual([
      { ...initial, file: 'workflows/archive/report.ts', nameSource: 'explicit' },
    ]);
  });

  it('keeps explicit names visible after moving code and respects configured source paths', async () => {
    const root = await project();
    await write(root, 'void.config.ts', "export default { sourceDir: 'src' };");
    await write(
      root,
      'src/routes/rooms/[room].ws.ts',
      "export default defineRoom({ name: 'chat-room', messages: {} });",
    );
    await write(root, 'routes/ignored.ws.ts', 'export default defineRoom({});');
    const info = getProjectInfo(root);
    expect(info.resources).toEqual([
      {
        file: 'src/routes/rooms/[room].ws.ts',
        definition: 'defineRoom',
        name: 'chat-room',
        nameSource: 'explicit',
        className: 'ChatRoomWs',
        bindingName: 'ChatRoomWs',
        route: '/rooms/:room',
      },
    ]);
    expect(formatProjectInfo(info)).toContain('Explicit name: chat-room');
    expect(formatProjectInfo(info)).not.toContain('add this');
    expect(await readFile(join(root, 'void.config.ts'), 'utf8')).toBe(
      "export default { sourceDir: 'src' };",
    );
  });

  it('shows unmatched recorded identities without guessing a source or revealing other lock values', async () => {
    const root = await project();
    await write(root, 'routes/chat/[room].ws.ts', 'export default defineRoom({ messages: {} });');
    await write(
      root,
      'void.lock.json',
      JSON.stringify({
        version: 1,
        resolved: {
          vars: { API_TOKEN: 'not-for-output' },
          migrations: [
            {
              tag: 'void-durable-counter-store-v1',
              new_sqlite_classes: ['CounterStoreDurableObject'],
            },
          ],
          durable_objects: {
            bindings: [
              { name: 'ChatRoomWs', class_name: 'ChatRoomWs' },
              { name: 'COUNTER_STORE', class_name: 'CounterStoreDurableObject' },
              { name: 'External', class_name: 'RemoteWs', script_name: 'another-worker' },
              { name: 'LEGACY', class_name: 'CustomState' },
            ],
          },
        },
      }),
    );
    const info = getProjectInfo(root);
    expect(info.recordedResources).toEqual([
      {
        className: 'CounterStoreDurableObject',
        bindingName: 'COUNTER_STORE',
        name: 'counter-store',
        definition: 'defineDurableState',
      },
      { className: 'CustomState', bindingName: 'LEGACY' },
    ]);
    const output = formatProjectInfo(info);
    expect(output).toContain('no matching source definition');
    expect(output).toContain('If this is the resource you moved');
    expect(output).toContain('Restore the original definition from source history');
    expect(output).not.toContain('not-for-output');
    expect(output).not.toContain('RemoteWs');
    expect(JSON.stringify(info)).not.toContain('API_TOKEN');
  });

  it('does not suggest a durable name unless the recorded migration tag also matches', async () => {
    const root = await project();
    await write(
      root,
      'void.lock.json',
      JSON.stringify({
        version: 1,
        resolved: {
          migrations: [
            { tag: 'legacy-counter-v1', new_sqlite_classes: ['CounterStoreDurableObject'] },
          ],
          durable_objects: {
            bindings: [{ name: 'COUNTER_STORE', class_name: 'CounterStoreDurableObject' }],
          },
        },
      }),
    );
    expect(getProjectInfo(root).recordedResources).toEqual([
      { className: 'CounterStoreDurableObject', bindingName: 'COUNTER_STORE' },
    ]);
  });

  it('recovers WebSocket names from recorded classes while preserving acronym case', async () => {
    const root = await project();
    await write(
      root,
      'void.lock.json',
      JSON.stringify({
        version: 1,
        resolved: {
          durable_objects: { bindings: [{ name: 'APIChatWs', class_name: 'APIChatWs' }] },
        },
      }),
    );
    expect(getProjectInfo(root).recordedResources).toEqual([
      {
        className: 'APIChatWs',
        bindingName: 'APIChatWs',
        name: 'APIChat',
        definition: 'defineRoom | defineWebSocket',
      },
    ]);
  });

  it('has useful empty-project output and valid JSON without log decoration', async () => {
    const root = await project();
    const output = vi.spyOn(console, 'log').mockImplementation(() => {});
    await runInfoCommand(root, { json: false });
    expect(output).toHaveBeenLastCalledWith(
      'No persistent resource definitions found in this project.',
    );
    await runInfoCommand(root, { json: true });
    expect(JSON.parse(String(output.mock.calls.at(-1)?.[0]))).toEqual({
      calledBy: [],
      resources: [],
      recordedResources: [],
    });
    expect(await readdir(root)).toEqual([]);
  });
});
