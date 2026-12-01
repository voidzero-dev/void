import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { it, onTestFinished } from 'vite-plus/test';
import {
  createIsolatedPlayground,
  killChild,
  spawnFixtureServer,
  startServer,
  waitForServer,
} from '../../../../test/integration-helpers.ts';

it('refreshes the Worker when a Workflow is added, renamed, or deleted during dev', async () => {
  const fixture = createIsolatedPlayground(
    join(import.meta.dirname, '../../../..'),
    'playground/ssr',
  );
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
  writeFileSync(file, workflow('onboarding'));
  await waitForBindings('WORKFLOW_ONBOARDING');
  rmSync(file);
  await waitForBindings();
}, 60_000);
