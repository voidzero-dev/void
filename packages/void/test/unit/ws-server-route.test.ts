import { Hono } from 'hono';
import { expect, it, vi } from 'vite-plus/test';
import { forwardWebSocketRequest } from '../../src/runtime/ws/server.ts';
import type { WebSocketRouteMeta } from '../../src/runtime/ws/server.ts';

vi.mock('cloudflare:workers', () => ({ DurableObject: class {} }));

const ROUTES: Array<WebSocketRouteMeta> = [
  { pattern: '/chat/:room', params: ['room'], className: 'ChatWs', bindingName: 'CHAT_WS' },
  {
    pattern: '/files/:path{.+}',
    params: ['path'],
    className: 'FilesWs',
    bindingName: 'FILES_WS',
  },
];

/** Mounts the routes as the generated Worker does, and records which instance each upgrade reaches. */
function createApp() {
  const instances: Array<string> = [];
  const binding = {
    idFromName: (name: string) => name,
    get: (name: string) => ({
      fetch: async () => {
        instances.push(name);
        return new Response('forwarded');
      },
    }),
  };
  const app = new Hono<{ Bindings: Record<string, unknown> }>();
  for (const route of ROUTES) {
    app.all(route.pattern, (c) => forwardWebSocketRequest(c.req.raw, c.env, route));
  }
  const env = { CHAT_WS: binding, FILES_WS: binding };
  const upgrade = (path: string) => app.request(path, { headers: { upgrade: 'websocket' } }, env);
  return { upgrade, instances };
}

it.each(['/chat/%E0%A4%A', '/chat/100%', '/files/docs/%ZZ/readme'])(
  'rejects a malformed percent escape in %s with 400 before reaching a room',
  async (path) => {
    const { upgrade, instances } = createApp();

    const response = await upgrade(path);

    expect(response.status).toBe(400);
    expect(await response.text()).toBe('Bad Request: malformed percent-encoding in the URL path.');
    expect(instances).toEqual([]);
  },
);

it.each([
  ['/chat/general', 'room=general'],
  ['/chat/caf%C3%A9', 'room=café'],
  ['/chat/a%2Fb', 'room=a/b'],
  ['/chat/100%25', 'room=100%'],
  ['/chat/%00', 'room=\u0000'],
  ['/files/docs/read%20me', 'path=docs/read me'],
])('forwards %s to instance %s', async (path, instance) => {
  const { upgrade, instances } = createApp();

  const response = await upgrade(path);

  expect(await response.text()).toBe('forwarded');
  expect(instances).toEqual([instance]);
});
