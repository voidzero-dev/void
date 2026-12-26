/**
 * What a deploy says other apps may call comes from the Worker it built. Each build here swaps in
 * other route files, compiles them, and puts the first ones back, as a custom build may.
 */
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test';
import { execFileAsync } from '../../../../test/child-process.ts';
import { createPackageFixtureDir } from '../../../../test/fixture-dir.ts';
import type { PlatformClient } from '../../src/cli/client.ts';
import { runFullDeploy } from '../../src/cli/deploy-managed-full.ts';
import { readConfig } from '../../src/config.ts';
import { prepareDeployArtifact } from '../../src/deploy.ts';
import { createTestApp } from '../../src/testing/index.ts';
import { isolateVoidHome } from '../helpers/temp-void-home.ts';

const { upload } = vi.hoisted(() => ({
  upload: vi.fn(
    async (
      _input: Parameters<
        typeof import('../../src/cli/deploy-managed-events.ts').streamDirectR2Deploy
      >[0],
    ) => ({
      event: 'done' as const,
      deployment: 'dep_test',
      url: 'https://app.test',
      workers: 1,
      assets: 0,
    }),
  ),
}));
vi.mock('../../src/cli/void-home.ts', () => import('../helpers/temp-void-home.ts'));
isolateVoidHome();
vi.mock('../../src/cli/deploy-managed-events.ts', async (original) => ({
  ...(await original<typeof import('../../src/cli/deploy-managed-events.ts')>()),
  streamDirectR2Deploy: upload,
}));

const packageRoot = join(import.meta.dirname, '../..');
const route = (app: string, method: string) =>
  `export const allowApps = ['${app}'];\nexport const ${method} = () => new Response('ok');\n`;
const room = (allowApps: string) =>
  `import { defineRoom } from 'void/ws';
const any = { '~standard': { version: 1, vendor: 'test', validate: (value) => ({ value }) } };
${allowApps}
export default defineRoom({ messages: { client: any, server: any } });
`;
const files = {
  'package.json': '{"name":"inbox","type":"module"}',
  'vite.config.ts':
    "import { voidPlugin } from 'void'; export default { plugins: [voidPlugin()] };",
  'void.config.ts': `export default {
  callers: { dashboard: 'dashboard', reports: 'reports' },
  inference: { build: 'node build.mjs' },
};`,
  'routes/api.ts': route('dashboard', 'GET'),
  'routes/feed.ws.ts': '',
  'staged/api.ts': route('reports', 'POST'),
  'staged/feed.ws.ts': '',
  'build.mjs': `import { spawnSync } from 'node:child_process';
import { copyFileSync, readFileSync, writeFileSync } from 'node:fs';
const names = ['api.ts', 'feed.ws.ts'];
const first = names.map((name) => readFileSync('routes/' + name));
for (const name of names) copyFileSync('staged/' + name, 'routes/' + name);
const { status } = spawnSync('vp', ['build'], { stdio: 'inherit', shell: process.platform === 'win32' });
names.forEach((name, index) => writeFileSync('routes/' + name, first[index]));
process.exit(status ?? 1);
`,
};

let root: string;

async function writeProject(changed: Partial<typeof files>): Promise<void> {
  await Promise.all(
    Object.entries({ ...files, ...changed }).map(async ([name, source]) => {
      await mkdir(dirname(join(root, name)), { recursive: true });
      await writeFile(join(root, name), source);
    }),
  );
}

beforeEach(async () => {
  upload.mockClear();
  root = await createPackageFixtureDir(packageRoot, 'app-calls-built-');
  await mkdir(join(root, 'node_modules'));
  await symlink(packageRoot, join(root, 'node_modules/void'), 'junction');
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const preflight = vi.fn(async () => ({ needed: [], skipped: 0 }));
const requireCapability = vi.fn(async (_capability: string, _unavailable: string) => {});
const client = { preflight, requireCapability } as unknown as PlatformClient;

async function deploy(): Promise<string> {
  let printed = '';
  const write = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    printed += String(chunk);
    return true;
  });
  try {
    await runFullDeploy(root, { projectId: 'proj_test', slug: 'inbox' }, client, readConfig(root));
  } finally {
    write.mockRestore();
  }
  return stripVTControlCharacters(printed);
}

it('sends and prints what the build compiled, not the files it put back', async () => {
  const plain = room('');
  await writeProject({ 'routes/feed.ws.ts': plain, 'staged/feed.ws.ts': plain });
  const printed = await deploy();

  expect(await readFile(join(root, 'routes/api.ts'), 'utf8')).toBe(files['routes/api.ts']);
  expect(upload.mock.calls[0][0].manifest).toMatchObject({
    appCallRoutes: [{ pattern: '/api', methods: ['POST'], apps: ['reports'] }],
  });
  expect(printed).toContain('Called by  reports');
  expect(printed).toContain('POST  /api');
  expect(printed).not.toContain('dashboard');

  // An artifact prepared from the same output says the same.
  const { artifact } = await prepareDeployArtifact(root);
  expect(artifact.manifest).toMatchObject({ appCallRoutes: [{ apps: ['reports'] }] });
}, 120_000);

it('stops before anything is uploaded when the build adds the first allowApps to a WebSocket file', async () => {
  await writeProject({
    'routes/feed.ws.ts': room(''),
    'staged/feed.ws.ts': room("export const allowApps = ['reports'];"),
  });
  preflight.mockClear();
  requireCapability.mockImplementation(async (capability, unavailable) => {
    if (capability === 'appCallSockets') {
      throw new Error(unavailable);
    }
  });
  await expect(deploy()).rejects.toThrow('void platform upgrade');
  expect(preflight).not.toHaveBeenCalled();
  expect(upload).not.toHaveBeenCalled();
}, 120_000);

it('records what a native build compiled, which is what its Worker enforces', async () => {
  const plain = room('');
  await writeProject({ 'routes/feed.ws.ts': plain, 'staged/feed.ws.ts': plain });
  await execFileAsync('node', ['build.mjs'], { cwd: root });

  const recorded = JSON.parse(await readFile(join(root, 'dist/ssr.app-calls.json'), 'utf8')) as {
    appCallRoutes: Array<{ apps: Array<string> }>;
  };
  expect(recorded.appCallRoutes).toEqual([
    { pattern: '/api', methods: ['POST'], apps: ['reports'] },
  ]);
  const app = await createTestApp({ root });
  try {
    const status = async (caller: string) =>
      (await app.fetch('/api', { method: 'POST', caller: { app: caller } })).status;
    expect([await status('reports'), await status('dashboard')]).toEqual([200, 403]);
  } finally {
    await app.dispose();
  }
}, 120_000);
