import type { ChildProcess } from 'node:child_process';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, expect, it } from 'vite-plus/test';
import {
  createIsolatedPlayground,
  killChild,
  spawnFixtureServer,
  startServer,
} from '../../../../test/integration-helpers.ts';
import type { IsolatedPlayground } from '../../../../test/integration-helpers.ts';

// A page render imports its page and layouts after the middleware and the loader ran. When adding
// or deleting a route evaluates every Worker module again, a request that is waiting at that moment
// has the React of react-dom/server from before and the React of its layout from after, and
// rendering fails with "Cannot read properties of null (reading 'useContext')".

const ROOT = join(import.meta.dirname, '..', '..', '..', '..');
const HOME_TEXT = 'This is the React Pages playground.';

let fixture: IsolatedPlayground;
let child: ChildProcess | undefined;
let base: string;
let output: () => string;

const file = (path: string) => join(fixture.root, path);

async function render(path: string): Promise<{ status: number; body: string }> {
  const response = await fetch(base + path, { redirect: 'manual' });
  return { status: response.status, body: await response.text() };
}

/**
 * Renders the home page, and runs `change` while the request waits in middleware. The request
 * continues once `applied` is true, so the change always lands in the middle of it.
 */
async function renderDuring(change: () => Promise<void>, applied: () => Promise<boolean>) {
  const id = crypto.randomUUID();
  const page = render(`/?hold=${id}`);
  await expect.poll(async () => (await render(`/?held=${id}`)).body).toBe('true');
  await change();
  await expect.poll(applied, { timeout: 20_000 }).toBe(true);
  // A reload of the Worker program can still be running when the change first shows.
  await delay(500);
  await render(`/?release=${id}`);
  return page;
}

beforeAll(async () => {
  fixture = await createIsolatedPlayground(ROOT, 'playground/react-pages');
  // The held requests live on globalThis, which survives a reload of the Worker program. A waiting
  // request polls, because workerd does not let one request resolve another's promise.
  await writeFile(
    file('middleware/00.hold.ts'),
    `import { defineMiddleware } from 'void';

const held: Map<string, boolean> = ((globalThis as any).__held ??= new Map());

export default defineMiddleware(async (c, next) => {
  const { hold, held: check, release } = c.req.query();
  if (check) return c.text(String(held.has(check)));
  if (release) {
    held.set(release, true);
    return c.text('released');
  }
  if (hold) {
    held.set(hold, false);
    while (!held.get(hold)) await new Promise((resolve) => setTimeout(resolve, 50));
  }
  await next();
});
`,
  );
  const server = await startServer(
    (port) => (child = spawnFixtureServer(fixture.root, 'dev', port)),
    60_000,
  );
  ({ base, output } = server);
  expect((await render('/')).body).toContain(HOME_TEXT);
}, 90_000);

afterAll(async () => {
  if (child) {
    await killChild(child);
  }
  await fixture?.cleanup();
});

it('finishes a render while a page is added and deleted', async () => {
  const added = file('pages/added.tsx');

  const duringAdd = await renderDuring(
    () => writeFile(added, 'export default () => <p>Added page</p>;\n'),
    async () => (await render('/added')).body.includes('Added page'),
  );
  expect(duringAdd.body, output()).toContain(HOME_TEXT);
  expect(duringAdd.status).toBe(200);

  const duringDelete = await renderDuring(
    () => rm(added),
    async () => (await render('/added')).status === 404,
  );
  expect(duringDelete.body, output()).toContain(HOME_TEXT);
  expect(duringDelete.status).toBe(200);
}, 60_000);

it('finishes a render while the redirect rules change', async () => {
  const page = await renderDuring(
    () => writeFile(file('public/_redirects'), '/old-home / 302\n'),
    async () => (await render('/old-home')).status === 302,
  );
  expect(page.body, output()).toContain(HOME_TEXT);
  expect(page.status).toBe(200);
}, 60_000);
