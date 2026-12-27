/**
 * Two built apps that call each other in a loop, each time inside `beginRequest()`. The calls run
 * through workerd's own service bindings, as on a native deploy.
 */
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { getWorkerConfigPath } from '@cloudflare/build-output-utils';
import { createTestServer } from '@cloudflare/test-server';
import { appCallBindingName } from '@void/deploy-core';
import { afterAll, beforeAll, expect, it } from 'vite-plus/test';
import { execFileAsync } from '../../../../test/child-process.ts';
import { createPackageFixtureDir } from '../../../../test/fixture-dir.ts';

const packageRoot = join(import.meta.dirname, '../..');

/** `name` calls `other`, which calls `name`. The loop ends by itself after 10 calls. */
async function buildApp(name: string, other: string): Promise<string> {
  const root = await createPackageFixtureDir(packageRoot, `app-calls-loop-${name}-`);
  const files = {
    'package.json': JSON.stringify({ name, type: 'module' }),
    'vite.config.ts':
      "import { voidPlugin } from 'void'; export default { plugins: [voidPlugin()] };",
    'void.config.ts': `export default {
  cloudflare: { compatibility_date: '2026-03-24' },
  apps: { ${other}: { project: '${other}' } },
  callers: { ${other}: '${other}' },
};`,
    'routes/api/loop.ts': `import { beginRequest, defineHandler } from 'void';
import { callApp } from 'void/apps';
export const allowApps = ['${other}'];
export const GET = defineHandler(async (c) => {
  const calls = Number(c.req.query('calls'));
  if (calls === 10) return c.json(['never refused']);
  const next = '/api/loop?calls=' + (calls + 1);
  try {
    const response = await beginRequest(() => callApp('${other}', next));
    return c.json(['${name}', ...(await response.json())]);
  } catch (error) {
    return c.json(['${name}', error.code]);
  }
});
`,
  };
  await Promise.all(
    Object.entries(files).map(async ([file, source]) => {
      await mkdir(dirname(join(root, file)), { recursive: true });
      await writeFile(join(root, file), source);
    }),
  );
  await mkdir(join(root, 'node_modules'));
  await symlink(packageRoot, join(root, 'node_modules/void'), 'junction');
  await execFileAsync('vp', ['build'], { cwd: root, stdio: 'pipe' });
  // The service binding a native deploy adds, with this app's project in its props.
  const configPath = getWorkerConfigPath(root);
  const worker = JSON.parse(await readFile(configPath, 'utf8')) as { env?: object };
  const binding = {
    type: 'worker',
    worker: other,
    exportName: 'VoidAppCall',
    props: { caller: name },
  };
  await writeFile(
    configPath,
    JSON.stringify({
      ...worker,
      name,
      env: { ...worker.env, [appCallBindingName(other)]: binding },
    }),
  );
  return root;
}

const roots: Array<string> = [];
let server: ReturnType<typeof createTestServer>;
let dashboardUrl: URL;

beforeAll(async () => {
  roots.push(await buildApp('dashboard', 'inbox'), await buildApp('inbox', 'dashboard'));
  server = createTestServer();
  await server.update({ workers: roots.map((projectDir) => ({ projectDir })) });
  ({ url: dashboardUrl } = await server.listen());
}, 60_000);

afterAll(async () => {
  await server?.close();
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

it('refuses the fifth nested call when each is made in beginRequest()', async () => {
  const response = await fetch(new URL('/api/loop?calls=0', dashboardUrl));
  expect(await response.json()).toEqual([
    // The browser's request, then four calls. The fifth is refused.
    'dashboard',
    'inbox',
    'dashboard',
    'inbox',
    'dashboard',
    'refused',
  ]);
}, 20_000);
