import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vite-plus/test';
import {
  createIsolatedPlayground,
  killChild,
  spawnFixtureServer,
  startServer,
} from '../../../../test/integration-helpers.ts';

it('keeps the app running and the stored state when a durable-objects/ file is removed', async () => {
  const fixture = await createIsolatedPlayground(
    join(import.meta.dirname, '../../../..'),
    'playground/websockets',
  );
  onTestFinished(() => fixture.cleanup());
  const definition = (name: string) => join(fixture.root, 'durable-objects', `${name}.ts`);
  const route = (name: string) => join(fixture.root, 'routes', `count-${name}.ts`);
  const add = async (name: string) => {
    await writeFile(
      definition(name),
      `import { defineDurableState } from 'void/durable';
export default defineDurableState({
  initialState: { count: 0 },
  methods: { add(context) { return ++context.state.count; } },
});
`,
    );
    await writeFile(
      route(name),
      `import { defineHandler } from 'void';
import State from '../durable-objects/${name}';
export const GET = defineHandler(async (c) => c.json(await State.get('main').add()));
`,
    );
  };
  const count = async (names: Array<string>) => {
    const { base, child } = await startServer(
      (port) => spawnFixtureServer(fixture.root, 'dev', port),
      30_000,
    );
    try {
      return await Promise.all(
        names.map(async (name) => (await fetch(`${base}/count-${name}`)).json()),
      );
    } finally {
      await killChild(child);
    }
  };

  await mkdir(join(fixture.root, 'durable-objects'));
  await add('cart');
  await add('lobby');
  expect(await count(['cart', 'lobby'])).toEqual([1, 1]);

  await Promise.all([rm(definition('lobby')), rm(route('lobby'))]);
  expect(await count(['cart'])).toEqual([2]);

  await add('lobby');
  expect(await count(['cart', 'lobby'])).toEqual([3, 2]);
}, 90_000);
