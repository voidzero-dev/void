import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vite-plus/test';
import {
  createIsolatedPlayground,
  killChild,
  spawnFixtureServer,
  startServer,
  waitForServer,
} from '../../../../test/integration-helpers.ts';

const repository = join(import.meta.dirname, '../../../..');

it('refreshes the Worker when a Workflow is added, renamed, or deleted during dev', async () => {
  const fixture = createIsolatedPlayground(repository, 'playground/ssr');
  onTestFinished(() => fixture.cleanup());
  const route = '/api/workflow-bindings';
  writeFileSync(
    join(fixture.root, 'routes', route + '.ts'),
    `import { defineHandler } from 'void';
export const GET = defineHandler(c => Response.json(Object.keys(c.env).filter(key => key.startsWith('WORKFLOW_'))));`,
  );
  const server = await startServer((port) => spawnFixtureServer(fixture.root, 'dev', port), 20_000);
  onTestFinished(() => killChild(server.child));
  const waitForBindings = (...bindings: Array<string>) =>
    waitForServer(server.base + route, 10_000, {
      expectStatus: 200,
      expectBody: JSON.stringify(bindings),
      diagnostics: server.output,
    });
  await waitForBindings();
  const directory = join(fixture.root, 'workflows');
  mkdirSync(directory);
  const file = join(directory, 'welcome.ts');
  const workflow = (name: string) =>
    `import { defineWorkflow } from 'void/workflows';
export default defineWorkflow({ name: ${JSON.stringify(name)}, async run(event, step) { return step.do('greet', async () => 'hello'); } });`;
  writeFileSync(file, workflow('welcome'));
  await waitForBindings('WORKFLOW_WELCOME');
  const declaration = join(fixture.root, '.void', 'bindings.d.ts');
  expect(readFileSync(declaration, 'utf8')).toContain('"WORKFLOW_WELCOME": Workflow');
  writeFileSync(file, workflow('onboarding'));
  await waitForBindings('WORKFLOW_ONBOARDING');
  expect(readFileSync(declaration, 'utf8')).not.toContain('WORKFLOW_WELCOME');
  rmSync(file);
  await waitForBindings();
  expect(existsSync(declaration)).toBe(false);
}, 60_000);

it('discovers new routes when sourceDir is inside workflows/', async () => {
  const fixture = createIsolatedPlayground(repository, 'playground/ssr');
  onTestFinished(() => fixture.cleanup());
  const directory = join(fixture.root, 'workflows');
  rmSync(join(fixture.root, 'routes'), { recursive: true });
  mkdirSync(join(directory, 'routes'), { recursive: true });
  writeFileSync(
    join(directory, 'routes', 'index.ts'),
    "export const GET = () => new Response('home');",
  );
  writeFileSync(join(fixture.root, 'void.config.ts'), "export default { sourceDir: 'workflows' };");
  const server = await startServer((port) => spawnFixtureServer(fixture.root, 'dev', port), 20_000);
  onTestFinished(() => killChild(server.child));
  writeFileSync(
    join(directory, 'routes', 'added.ts'),
    "export const GET = () => new Response('new route');",
  );
  await waitForServer(server.base + '/added', 10_000, {
    expectBody: 'new route',
    expectStatus: 200,
    diagnostics: server.output,
  });
});

it('types the explicit binding and its payload in a prepared consumer', async () => {
  const fixture = createIsolatedPlayground(repository, 'playground/ssr');
  onTestFinished(() => fixture.cleanup());
  const directory = join(fixture.root, 'workflows');
  mkdirSync(directory);
  writeFileSync(
    join(directory, 'notify.ts'),
    `import type { CloudBindings } from 'void/handler';
import { defineWorkflow } from 'void/workflows';
export default defineWorkflow<{ id: string }, CloudBindings>({
  async run(event, step, { env }) {
    if (event.payload.id === 'first') {
      return step.do('start next', async () => (await env.WORKFLOW_NOTIFY.create({ params: { id: 'next' } })).id);
    }
  },
});`,
  );
  const { prepareProject } = await import('../../src/codegen/prepare.ts');
  await prepareProject(fixture.root);
  const declaration = join(fixture.root, '.void', 'bindings.d.ts');
  expect(readFileSync(declaration, 'utf8')).toContain('"WORKFLOW_NOTIFY": Workflow');
  writeFileSync(
    join(fixture.root, 'binding.ts'),
    `import { defineHandler } from 'void';
import Notify from './workflows/notify';
export const GET = defineHandler(async c => {
  await Notify.create(c.env.WORKFLOW_NOTIFY, { params: { id: 'hello' } });
  // @ts-expect-error The Workflow requires a string id.
  await Notify.create(c.env.WORKFLOW_NOTIFY, { params: { id: 42 } });
  return 'ok';
});`,
  );
  writeFileSync(
    join(fixture.root, 'tsconfig.binding.json'),
    JSON.stringify({
      extends: './.void/tsconfig.json',
      compilerOptions: {
        strict: true,
        noEmit: true,
        module: 'ESNext',
        moduleResolution: 'Bundler',
        target: 'ES2022',
        types: ['void/env'],
        skipLibCheck: true,
      },
      include: ['binding.ts'],
    }),
  );
  execFileSync(
    process.execPath,
    [join(repository, 'node_modules/typescript/bin/tsc'), '-p', 'tsconfig.binding.json'],
    { cwd: fixture.root },
  );
});

it.each(['cjs', 'cts'])(
  'identifies a CommonJS .%s helper that the development Worker cannot load',
  async (extension) => {
    const fixture = createIsolatedPlayground(repository, 'playground/ssr');
    onTestFinished(() => fixture.cleanup());
    const directory = join(fixture.root, 'workflows');
    mkdirSync(directory);
    writeFileSync(join(directory, `_reader.${extension}`), 'exports.read = () => "result";');
    writeFileSync(
      join(directory, 'read.ts'),
      `import { defineWorkflow } from 'void/workflows';
import { read } from './_reader.${extension}';
export default defineWorkflow({ async run(event, step) { return step.do('read', async () => read()); } });`,
    );
    await expect(
      startServer((port) => spawnFixtureServer(fixture.root, 'dev', port), 10_000),
    ).rejects.toThrow(/workflows\/_reader\.c[jt]s.*ES module/);
  },
);
