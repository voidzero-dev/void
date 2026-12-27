import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { expect, it, onTestFinished } from 'vite-plus/test';
import { spawnAsync } from '../../../../test/child-process.ts';
import {
  createIsolatedPlayground,
  killChild,
  spawnFixtureServer,
  startServer,
  waitForServer,
} from '../../../../test/integration-helpers.ts';
import { pathExists } from '../../../../test/path-exists.ts';
import { prepareProject } from '../../src/codegen/prepare.ts';

const repository = join(import.meta.dirname, '../../../..');
const workflowImport = "import { defineWorkflow } from 'void/workflows';";

async function project() {
  const fixture = await createIsolatedPlayground(repository, 'playground/ssr');
  onTestFinished(fixture.cleanup);
  const { root } = fixture;
  return {
    root,
    async write(path: string, source: string) {
      const file = join(root, path);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, source);
    },
    async dev() {
      const server = await startServer((port) => spawnFixtureServer(root, 'dev', port), 20_000);
      onTestFinished(() => killChild(server.child));
      return (path: string, expectBody: string) =>
        waitForServer(server.base + path, 10_000, {
          expectStatus: 200,
          expectBody,
          diagnostics: server.output,
        });
    },
  };
}

async function checkTypes(root: string, allowJs?: boolean) {
  await writeFile(
    join(root, 'tsconfig.consumer.json'),
    JSON.stringify({
      extends: './.void/tsconfig.json',
      compilerOptions: {
        strict: true,
        noEmit: true,
        allowImportingTsExtensions: true,
        target: 'ES2022',
        lib: ['ES2022', 'DOM'],
        module: 'NodeNext',
        jsx: 'preserve',
        allowJs,
        types: allowJs === undefined ? ['void/env'] : [],
        skipLibCheck: allowJs === undefined,
      },
      include: ['consumer.mts'],
      // Isolate JavaScript declarations from the playground's unrelated route declarations.
      ...(allowJs !== undefined && { files: ['.void/bindings.d.ts'] }),
    }),
  );
  const tsc = await spawnAsync(
    process.execPath,
    [join(repository, 'node_modules/typescript/bin/tsc'), '-p', 'tsconfig.consumer.json'],
    { cwd: root, encoding: 'utf8' },
  );
  expect(tsc.status, tsc.stdout + tsc.stderr).toBe(0);
}

it('updates the running Worker and generated binding types as Workflows change', async () => {
  const app = await project();
  const route = '/api/workflow-bindings';
  await app.write(
    'routes' + route + '.ts',
    `import { defineHandler } from 'void';
export const GET = defineHandler(c => Response.json(Object.keys(c.env).filter(key => key.startsWith('WORKFLOW_'))));`,
  );
  const wait = await app.dev();
  await wait(route, '[]');

  const file = 'workflows/welcome.tsx';
  const declaration = join(app.root, '.void/bindings.d.ts');
  for (const name of ['welcome', 'onboarding']) {
    await app.write(
      file,
      `${workflowImport}
export default defineWorkflow({ name: '${name}', async run() { return (<p>Hello</p>).props.children; } });`,
    );
    const binding = 'WORKFLOW_' + name.toUpperCase();
    await wait(route, JSON.stringify([binding]));
    expect(await readFile(declaration, 'utf8')).toContain(JSON.stringify(binding));
  }
  expect(await readFile(declaration, 'utf8')).not.toContain('WORKFLOW_WELCOME');
  await rm(join(app.root, file));
  await wait(route, '[]');
  expect(await pathExists(declaration)).toBe(false);
}, 60_000);

/** Rename a Workflow while `plugin`, the source of a Vite plugin, interferes with the dev server. */
async function renameWorkflow(plugin: string, server = '{}') {
  const app = await project();
  const route = '/api/workflow-bindings';
  const file = 'workflows/welcome.ts';
  const workflow = (name: string) =>
    `${workflowImport}\nexport default defineWorkflow({ name: '${name}', async run() {} });`;
  await app.write(
    'routes' + route + '.ts',
    `import { defineHandler } from 'void';
export const GET = defineHandler(c => Response.json(Object.keys(c.env).filter(key => key.startsWith('WORKFLOW_'))));`,
  );
  await app.write(file, workflow('welcome'));
  await app.write('src/locked/note.ts', '');
  await app.write(
    'vite.config.ts',
    `import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import react from '@vitejs/plugin-react';
import { normalizePath } from 'vite';
import { defineConfig } from 'vite-plus';
import { voidPlugin } from 'void';
const file = normalizePath(${JSON.stringify(join(app.root, file))});
const renamed = ${JSON.stringify(workflow('onboarding'))};
const route = ${JSON.stringify(route)};
const locked = normalizePath(${JSON.stringify(join(app.root, 'src/locked'))});
export default defineConfig({ server: ${server}, plugins: [react(), ${plugin}, voidPlugin()] });`,
  );
  const wait = await app.dev();
  await wait(route, '["WORKFLOW_WELCOME"]');
  return {
    wait,
    write: app.write,
    save: (finished: boolean) => app.write(file, finished ? workflow('onboarding') : ''),
    renamed: () => wait(route, '["WORKFLOW_ONBOARDING"]'),
  };
}

// Polling reports a second write within the 50 ms in which the watcher drops it.
const POLLING = '{ watch: { usePolling: true, interval: 15 } }';

it('applies a Workflow save that finishes just after the watcher reported it', async () => {
  const app = await renameWorkflow(
    `{
  name: 'finish-save',
  configureServer({ watcher }) {
    watcher.on('change', (path) => {
      if (normalizePath(path) === file && readFileSync(file, 'utf8') === '') {
        setTimeout(() => writeFileSync(file, renamed), 0);
      }
    });
  },
}`,
    POLLING,
  );
  await app.save(false);
  await app.renamed();
}, 60_000);

it('does not repeat a change when a plugin rewrites the changed file with the same contents', async () => {
  // With fs.watch on macOS, Vite itself repeats the change every 100 ms.
  const app = await renameWorkflow(
    `{
  name: 'rewrite-same-contents',
  configureServer({ watcher, middlewares }) {
    let changes = 0;
    watcher.on('change', (path) => {
      if (normalizePath(path) === locked + '/note.ts') {
        changes++;
        writeFileSync(path, readFileSync(path));
      }
    });
    // Answers 1.5 s after the request, enough for 20 repeated changes.
    middlewares.use('/changes', (_request, response) => {
      setTimeout(() => response.end(changes > 0 && changes < 5 ? 'settled' : 'changes: ' + changes), 1500);
    });
  },
}`,
    POLLING,
  );
  await app.write('src/locked/note.ts', 'saved');
  await app.wait('/changes', 'settled');
}, 60_000);

it('keeps serving when a saved file becomes unreadable', async () => {
  const app = await renameWorkflow(
    `{
  name: 'lock-directory',
  configureServer({ watcher, middlewares }) {
    let unlocked = false;
    watcher.on('change', (path) => {
      if (normalizePath(path) === locked + '/note.ts' && !unlocked) {
        chmodSync(locked, 0o000);
        setTimeout(() => {
          chmodSync(locked, 0o755);
          unlocked = true;
        }, 300);
      }
    });
    middlewares.use('/unlocked', (_request, response) => response.end(String(unlocked)));
  },
}`,
    // Linux and Windows use fs.watch. macOS uses it only without FSEvents.
    '{ watch: { useFsEvents: false } }',
  );
  await app.write('src/locked/note.ts', 'saved');
  await app.wait('/unlocked', 'true');
  await app.save(true);
  await app.renamed();
}, 60_000);

it('restarts for a renamed Workflow while requests arrive', async () => {
  // buildStart runs once the restarted Worker answers the old server's requests.
  const app = await renameWorkflow(`{
  name: 'request-during-restart',
  buildStart: {
    order: 'pre',
    sequential: true,
    async handler() {
      if (readFileSync(file, 'utf8') === renamed) {
        const { port } = this.environment.config.server;
        await fetch('http://127.0.0.1:' + port + route).then((response) => response.text());
      }
    },
  },
}`);
  await app.save(true);
  await app.renamed();
}, 60_000);

it('discovers new routes when sourceDir is inside workflows/', async () => {
  const app = await project();
  await rm(join(app.root, 'routes'), { recursive: true });
  await app.write('void.config.ts', "export default { sourceDir: 'workflows' };");
  await app.write('workflows/routes/index.ts', "export const GET = () => new Response('home');");
  const wait = await app.dev();
  await app.write(
    'workflows/routes/added.ts',
    "export const GET = () => new Response('new route');",
  );
  await wait('/added', 'new route');
});

it('typechecks the generated bindings for typed and native Workflows', async () => {
  const app = await project();
  await symlink(
    join(repository, 'packages/void/node_modules/zod'),
    join(app.root, 'node_modules/zod'),
    'junction',
  );
  await app.write(
    'workflows/notify.ts',
    `${workflowImport}
import { z } from 'zod';
export default defineWorkflow({
  params: z.object({ id: z.string().transform(Number) }),
  async run(event, step, { env }) {
    const id: number = event.payload.id;
    if (id === 1) return step.do('next', async () => (await env.WORKFLOW_NOTIFY.create({ params: { id: '2' } })).id);
  },
});`,
  );
  await app.write(
    'workflows/bill.mts',
    `import { WorkflowEntrypoint, type WorkflowEvent } from 'cloudflare:workers';
import { defineWorkflowEntrypoint } from 'void/workflows';
import type { CloudBindings } from 'void/handler';
class Bill extends WorkflowEntrypoint<CloudBindings, { invoice: number }> {
  async run(event: WorkflowEvent<{ invoice: number }>) {
    if (event.payload.invoice === 1) return (await this.env.WORKFLOW_BILL.create({ params: { invoice: 2 } })).id;
  }
}
export default defineWorkflowEntrypoint({ class: Bill });`,
  );
  await prepareProject(app.root);
  await app.write(
    'consumer.mts',
    `import Notify from './workflows/notify.ts';
import type { WorkflowBinding } from 'void/workflows';
import type { CloudBindings } from 'void/handler';
import type { WorkflowBatchCreateResult, WorkflowInstance } from 'void/cloudflare';
declare const env: CloudBindings;
const notify = env.WORKFLOW_NOTIFY;
const options = { params: { id: '1' } };
// @ts-expect-error Both the definition and the raw binding take the unparsed string.
await notify.create({ params: { id: 1 } });
await Notify.create(notify, options);
await Notify.createBatch(notify, { instances: [options] });
await Notify.createBatch({ count: 2, ...options });
await Notify.get(notify, 'hello');
const instance: WorkflowInstance = await notify.create(options);
const legacy: WorkflowInstance[] = await notify.createBatch([options]);
const list: WorkflowBatchCreateResult = await notify.createBatch({ instances: [options] });
const shared: WorkflowBatchCreateResult = await notify.createBatch({ count: 2, ...options });
await notify.deleteBatch([instance.id]);
// @ts-expect-error A required payload cannot be omitted.
await notify.create();
// @ts-expect-error A count-form batch also needs the payload.
await notify.createBatch({ count: 2 });
// @ts-expect-error Each object-form batch entry needs params.
await notify.createBatch({ instances: [{}] });
// @ts-expect-error The native class accepts invoice numbers.
await Notify.create(env.WORKFLOW_BILL, options);
declare const optional: WorkflowBinding<{ day?: string }>;
await optional.createBatch({ count: 2 });
declare const withUndefined: WorkflowBinding<{ month: string } | undefined>;
// @ts-expect-error Cloudflare delivers an empty object when params are omitted.
await withUndefined.create();
`,
  );
  await checkTypes(app.root);
});

it('types JavaScript Workflow bindings with and without allowJs', async () => {
  const app = await project();
  for (const file of ['mail.jsx', 'archive.mjs']) {
    await app.write(
      'workflows/' + file,
      `${workflowImport}
export default defineWorkflow({
  /** @param {import('void/workflows').WorkflowEvent<{ days: number }>} event */
  async run(event) { return event.payload.days; },
});`,
    );
  }
  await prepareProject(app.root);
  for (const allowJs of [false, true]) {
    await app.write(
      'consumer.mts',
      `import type {} from 'void/workflows';
declare const env: VoidGeneratedEnvBindings;
await env.WORKFLOW_MAIL.create({params: {days: 3}});
${allowJs ? '// @ts-expect-error Checked JSX requires numeric days.' : ''}
await env.WORKFLOW_MAIL.create({params: {days: 'three'}});
await env.WORKFLOW_ARCHIVE.create({params: {days: 3}});
${allowJs ? '// @ts-expect-error Checked .mjs requires numeric days too.' : ''}
await env.WORKFLOW_ARCHIVE.create({params: {days: 'three'}});`,
    );
    await checkTypes(app.root, allowJs);
  }
});

it.each(['cjs', 'cts'])(
  'diagnoses unsupported CommonJS .%s helpers in development',
  async (extension) => {
    const app = await project();
    await app.write('workflows/_read.' + extension, 'exports.read = () => "value";');
    await app.write(
      'workflows/job.ts',
      `${workflowImport}
import { read } from './_read.${extension}';
export default defineWorkflow({ async run() { return read(); } });`,
    );
    await expect(app.dev()).rejects.toThrow(/workflows\/_read\.c[jt]s.*ES module/);
  },
);
