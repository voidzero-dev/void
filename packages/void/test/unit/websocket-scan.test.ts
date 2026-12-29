import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vite-plus/test';
import {
  deriveWebSocketClassName,
  deriveWebSocketClassNameFromName,
  detectWebSocketDefinition,
  inferWebSocketResourceName,
  scanWebSocketRoutesSync,
} from '../../src/router/websocket.ts';

const roots: Array<string> = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map(async (root) => {
      await rm(root, { recursive: true, force: true });
    }),
  );
});

async function createRoute(root: string, path: string, source: string): Promise<string> {
  const file = join(root, 'routes', path);
  await mkdir(join(file, '..'), { recursive: true });
  await writeFile(file, source);
  return file;
}

async function createRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'void-websocket-scan-'));
  roots.push(root);
  return root;
}

describe('JSX WebSocket discovery', () => {
  it.each(
    ['tsx', 'jsx'].flatMap((ext) =>
      (['defineRoom', 'defineWebSocket'] as const).map((helper) => ({ ext, helper })),
    ),
  )('discovers .$ext $helper routes and filters environments', async ({ ext, helper }) => {
    const root = await createRoot();
    const source = `export default ${helper}({ onBeforeConnect() { return <p>Sign in</p>; } });`;
    await createRoute(root, `chat/[room].dev.ws.${ext}`, source);
    await createRoute(root, `chat/[room].prod.ws.${ext}`, source);
    await createRoute(root, `.well-known/status.ws.${ext}`, `export default ${helper}({});`);
    await createRoute(root, `_private.ws.${ext}`, source);
    await createRoute(root, `_private/hidden.ws.${ext}`, source);
    await createRoute(root, `.cache/ignored.ws.${ext}`, source);

    for (const environment of ['dev', 'prod'] as const) {
      expect(scanWebSocketRoutesSync(root, undefined, environment)).toEqual([
        expect.objectContaining({
          filePath: `.well-known/status.ws.${ext}`,
          pattern: '/.well-known/status',
        }),
        expect.objectContaining({
          filePath: `chat/[room].${environment}.ws.${ext}`,
          pattern: '/chat/:room',
          params: ['room'],
          env: environment,
          className: 'ChatRoomWs',
          bindingName: 'ChatRoomWs',
          mode: helper === 'defineRoom' ? 'room' : 'socket',
          hasAuthGate: true,
        }),
      ]);
    }
    expect(scanWebSocketRoutesSync(root)).toHaveLength(3);
  });

  it('stops at an onRequest that allowApps would never let run', async () => {
    const root = await createRoot();
    const source = (allowApps: string) =>
      `import { defineRoom } from 'void/ws';
${allowApps}
export default defineRoom({ onRequest() { return new Response(); } });`;
    await createRoute(root, 'computers/[computer].ws.ts', source(''));
    expect(scanWebSocketRoutesSync(root)).toHaveLength(1);
    await createRoute(
      root,
      'computers/[computer].ws.ts',
      source("export const allowApps = ['front-door'];"),
    );
    expect(() => scanWebSocketRoutesSync(root)).toThrow(
      "'computers/[computer].ws.ts' has allowApps and onRequest",
    );
  });

  it.each([
    ['spread in', '...shared', true],
    ['spread in through another object', '...nested', true],
    ['spread in, then removed', '...shared, onRequest: undefined', false],
    ['removed, then spread in', 'onRequest: undefined, ...shared', true],
    ['spread in, then removed by a spread', '...shared, ...none', false],
    ['null', 'onRequest: null', false],
    ['void 0', '...shared, onRequest: void 0', false],
    ['under a quoted name', "'onRequest': shared.onRequest", true],
    // The room says it when it starts.
    ['spread in from another file', '...imported', false],
  ])('sees an onRequest that is %s', async (_how, options, refused) => {
    const root = await createRoot();
    await createRoute(
      root,
      'computers.ws.ts',
      `import { defineRoom } from 'void/ws';
import { imported } from '../src/shared';
const shared = { onRequest() { return new Response(); } };
const nested = { ...shared };
const none = { onRequest: undefined };
export const allowApps = ['front-door'];
export default defineRoom({ ${options} });`,
    );
    const scan = () => scanWebSocketRoutesSync(root);
    if (refused) {
      expect(scan).toThrow("'computers.ws.ts' has allowApps and onRequest");
    } else {
      expect(scan()).toHaveLength(1);
    }
  });
});

describe('WebSocket resource names', () => {
  it.each([
    ['chat/[room].ws.ts', 'chat-room', 'ChatRoomWs'],
    ['(admin)/API/[...IDs].prod.ws.mts', 'API-IDs', 'APIIDsWs'],
    ['chat/index.dev.ws.js', 'chat-index', 'ChatIndexWs'],
    ['API_chat/roomID.ws.mjs', 'API-chat-roomID', 'APIChatRoomIDWs'],
    ['[...].ws.ts', 'WebSocket', 'WebSocketWs'],
    [String.raw`chat\[room].ws.ts`, 'chat-room', 'ChatRoomWs'],
    ['chat/[room].ws.tsx', 'chat-room', 'ChatRoomWs'],
    ['chat/[room].dev.ws.jsx', 'chat-room', 'ChatRoomWs'],
    ['(admin)/API/[...IDs].prod.ws.tsx', 'API-IDs', 'APIIDsWs'],
    [String.raw`chat\[room].ws.jsx`, 'chat-room', 'ChatRoomWs'],
  ])('preserves legacy identity for %s', (path, name, className) => {
    expect(inferWebSocketResourceName(path)).toBe(name);
    expect(deriveWebSocketClassName(path)).toBe(className);
    expect(deriveWebSocketClassNameFromName(name)).toBe(className);
  });

  it.each(['defineRoom', 'defineWebSocket'])(
    'pins %s identity unchanged, then preserves it after moving the route',
    async (helper) => {
      const root = await createRoot();
      const file = await createRoute(root, 'chat/[room].ws.ts', `export default ${helper}({})`);
      const [original] = scanWebSocketRoutesSync(root);
      const name = inferWebSocketResourceName(original.filePath);
      await writeFile(file, `export default ${helper}({ name: '${name}' })`);
      expect(scanWebSocketRoutesSync(root)[0]).toEqual({ ...original, name });
      const moved = join(root, 'routes', 'rooms', '[room].ws.ts');
      await mkdir(join(moved, '..'), { recursive: true });
      await rename(file, moved);
      expect(scanWebSocketRoutesSync(root)[0]).toEqual({
        ...original,
        name,
        filePath: 'rooms/[room].ws.ts',
        pattern: '/rooms/:room',
      });
    },
  );

  it('reads exported default constants, local options, template literals and auth gates', async () => {
    const root = await createRoot();
    const file = await createRoute(
      root,
      'chat.ws.ts',
      `
      const name = \`API-chat\`;
      const options = { ['name']: name, onBeforeConnect() {} };
      export const Chat = defineRoom(options);
      export default Chat;
    `,
    );
    expect(detectWebSocketDefinition(file)).toEqual({
      mode: 'room',
      hasAuthGate: true,
      name: 'API-chat',
    });
    expect(scanWebSocketRoutesSync(root)[0]).toMatchObject({
      className: 'APIChatWs',
      name: 'API-chat',
    });
  });

  it.each(["''", "'---'", '42', 'importedName', "'123-room'"])(
    'rejects invalid or unresolved explicit name %s',
    async (name) => {
      const root = await createRoot();
      await createRoute(root, 'chat.ws.ts', `export default defineRoom({ name: ${name} })`);
      expect(() => scanWebSocketRoutesSync(root)).toThrow('resource name must be');
    },
  );

  it.each([
    `import { defineRoom as room } from 'void/ws'; export default room({ name: 'chat-room' });`,
    `import { defineWebSocket as socket } from 'void/ws'; const chat = socket({ name: 'chat-room' }); export default chat;`,
    `import * as ws from 'void/ws'; export default ws.defineRoom({ name: 'chat-room' });`,
    `import * as ws from 'void/ws'; export default ws['defineWebSocket']({ name: 'chat-room' });`,
  ])('reads explicit identities through aliased or namespace imports', async (source) => {
    const root = await createRoot();
    await createRoute(root, 'moved.ws.ts', source);
    expect(scanWebSocketRoutesSync(root)[0]).toMatchObject({
      name: 'chat-room',
      className: 'ChatRoomWs',
    });
  });

  it.each([
    'export default defineRoom({ name: undefined });',
    'const identity = undefined; export default defineRoom({ name: identity });',
    `const base = { name: 'room' }; export default defineRoom({ ...base, name: undefined });`,
    `const noName = { name: undefined }; export default defineRoom({ name: 'room', ...noName });`,
    `import { defineRoom as room } from 'void/ws'; export default room({ name: undefined });`,
  ])('treats statically undefined names exactly as absent', async (source) => {
    const root = await createRoot();
    await createRoute(root, 'chat.ws.ts', source);
    const [route] = scanWebSocketRoutesSync(root);
    expect(route).not.toHaveProperty('name');
    expect(route?.className).toBe('ChatWs');
  });

  it.each([
    `import { defineRoom as room } from 'void/ws'; export default room({ name: getName() });`,
    `import * as ws from 'void/ws'; export default ws.defineRoom({ name: process.env.NAME });`,
    `const undefined = getName(); export default defineRoom({ name: undefined });`,
    `const { undefined } = options; export default defineRoom({ name: undefined });`,
    `function undefined() {} export default defineRoom({ name: undefined });`,
  ])(
    'rejects unresolved identities instead of inferring from the moved filename',
    async (source) => {
      const root = await createRoot();
      await createRoute(root, 'moved.ws.ts', source);
      expect(() => scanWebSocketRoutesSync(root)).toThrow('resource name must be');
    },
  );

  it('reads static spreads and rejects dynamic overrides of explicit names', async () => {
    const root = await createRoot();
    const file = await createRoute(
      root,
      'chat.ws.ts',
      `
      const identity = { name: 'chat' };
      export default defineRoom({ ...identity });
    `,
    );
    expect(scanWebSocketRoutesSync(root)[0]?.name).toBe('chat');
    await writeFile(file, `export default defineRoom({ name: 'chat', ...loadOptions() })`);
    expect(() => scanWebSocketRoutesSync(root)).toThrow('dynamic spread');
  });

  it('leaves legacy dynamic unnamed and let-default definitions unchanged', async () => {
    const root = await createRoot();
    const file = await createRoute(
      root,
      'chat.ws.ts',
      'let chat = defineRoom(loadOptions()); export default chat;',
    );
    expect(detectWebSocketDefinition(file)).toEqual({ mode: 'room', hasAuthGate: false });
    expect(scanWebSocketRoutesSync(root)[0]).not.toHaveProperty('name');
  });

  it('detects generated collisions even when raw names differ', async () => {
    const root = await createRoot();
    await createRoute(root, 'a.ws.ts', `export default defineRoom({ name: 'chat-room' })`);
    await createRoute(root, 'b.ws.ts', `export default defineRoom({ name: 'chat_room' })`);
    expect(() => scanWebSocketRoutesSync(root)).toThrow('duplicate generated name');
  });

  it('detects legacy generated collisions across route groups', async () => {
    const root = await createRoot();
    await createRoute(root, '(a)/chat.ws.ts', 'export default defineRoom({})');
    await createRoute(root, '(b)/chat.ws.ts', 'export default defineRoom({})');
    expect(() => scanWebSocketRoutesSync(root)).toThrow('duplicate generated name');
  });

  it('allows mutually exclusive dev/prod variants and rejects collisions within one environment', async () => {
    const root = await createRoot();
    await createRoute(root, 'chat.dev.ws.ts', `export default defineRoom({ name: 'chat' })`);
    await createRoute(root, 'chat.prod.ws.ts', `export default defineRoom({ name: 'chat' })`);
    expect(scanWebSocketRoutesSync(root)).toHaveLength(2);
    expect(scanWebSocketRoutesSync(root, undefined, 'prod')).toHaveLength(1);
    await createRoute(root, 'other.dev.ws.ts', `export default defineRoom({ name: 'chat' })`);
    expect(() => scanWebSocketRoutesSync(root)).toThrow('duplicate generated name');
    expect(scanWebSocketRoutesSync(root, undefined, 'prod')).toHaveLength(1);
  });

  it('orders a static WebSocket route ahead of a dynamic sibling', async () => {
    const root = await createRoot();
    await createRoute(root, 'chat/[room].ws.ts', 'export default defineRoom({})');
    await createRoute(root, 'chat/lobby.ws.ts', 'export default defineRoom({})');
    expect(scanWebSocketRoutesSync(root).map((route) => route.pattern)).toEqual([
      '/chat/lobby',
      '/chat/:room',
    ]);
  });
});
