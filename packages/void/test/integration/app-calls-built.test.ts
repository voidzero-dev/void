/**
 * What a deploy says other apps may call comes from the Worker it built. Each build here swaps in
 * other route files, compiles them, and puts the first ones back, as a custom build may.
 */
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { validateManifestShape } from '@void/deploy-core';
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
import { copyFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
const names = ['api.ts', 'feed.ws.ts'];
const first = names.map((name) => existsSync('routes/' + name) && readFileSync('routes/' + name));
for (const name of names) copyFileSync('staged/' + name, 'routes/' + name);
const { status } = spawnSync('vp', ['build'], { stdio: 'inherit', shell: process.platform === 'win32' });
names.forEach((name, index) => first[index] ? writeFileSync('routes/' + name, first[index]) : rmSync('routes/' + name));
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
  preflight.mockClear();
  requireCapability.mockReset();
  root = await createPackageFixtureDir(packageRoot, 'app-calls-built-');
  await mkdir(join(root, 'node_modules'));
  await symlink(packageRoot, join(root, 'node_modules/void'), 'junction');
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const preflight = vi.fn(async () => ({ needed: [], skipped: 0 }));
const requireCapability = vi.fn(async (_capability: string, _unavailable: string) => {});
const sendsFilesFirst = async () => false;
const client = { preflight, requireCapability, sendsFilesFirst } as unknown as PlatformClient;

async function deploy(skipBuild = false): Promise<string> {
  let printed = '';
  const write = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    printed += String(chunk);
    return true;
  });
  try {
    const project = { projectId: 'proj_test', slug: 'inbox' };
    await runFullDeploy(root, project, client, readConfig(root), undefined, skipBuild);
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

it('packages the room class compiled with a generated WebSocket grant', async () => {
  await writeProject({ 'staged/feed.ws.ts': room("export const allowApps = ['reports'];") });
  await rm(join(root, 'routes/feed.ws.ts'));
  await deploy();
  const { artifact } = await prepareDeployArtifact(root);
  for (const manifest of [upload.mock.calls[0][0].manifest, artifact.manifest]) {
    expect(manifest.appCallSocketRoutes).toEqual([{ pattern: '/feed', apps: ['reports'] }]);
    expect(manifest.websocket).toMatchObject({
      classes: ['FeedWs'],
      routes: [{ pattern: '/feed', className: 'FeedWs', mode: 'room' }],
    });
    expect(validateManifestShape(manifest)).toBeNull();
  }

  // An older build recorded only the grants, and the generated file is gone.
  const metadata = join(root, 'dist/ssr.app-calls.json');
  const built = JSON.parse(await readFile(metadata, 'utf8')) as { webSockets?: unknown };
  delete built.webSockets;
  await writeFile(metadata, JSON.stringify(built));
  upload.mockClear();
  preflight.mockClear();
  await expect(deploy(true)).rejects.toThrow('Missing the room for /feed');
  await expect(prepareDeployArtifact(root)).rejects.toThrow('Missing the room for /feed');
  expect(preflight).not.toHaveBeenCalled();
  expect(upload).not.toHaveBeenCalled();
}, 120_000);

async function buildWorker() {
  await execFileAsync('node', ['build.mjs'], {
    cwd: root,
    env: { ...process.env, VOID_DEPLOY_BUILD: '1' },
  });
}

it('keeps a build without callers closed when the config later adds one', async () => {
  const feed = room("export const allowApps = ['reports'];");
  await writeProject({
    'void.config.ts': 'export default {};',
    'routes/feed.ws.ts': feed,
    'staged/feed.ws.ts': feed,
  });
  await buildWorker();
  await writeFile(join(root, 'void.config.ts'), files['void.config.ts']);
  const printed = await deploy(true);
  const { artifact } = await prepareDeployArtifact(root);
  for (const manifest of [upload.mock.calls[0][0].manifest, artifact.manifest]) {
    expect(manifest.callers).toBeUndefined();
    expect(manifest.appCallSocketRoutes).toBeUndefined();
  }
  expect(printed).not.toContain('Called by');
}, 120_000);

it('requires a rebuild when a room would resume a removed or reassigned caller', async () => {
  const feed = room("export const allowApps = ['reports'];");
  await writeProject({ 'routes/feed.ws.ts': feed, 'staged/feed.ws.ts': feed });
  await buildWorker();
  for (const callers of [{ dashboard: 'dashboard' }, { reports: 'other-reports' }, {}]) {
    await writeFile(join(root, 'void.config.ts'), `export default ${JSON.stringify({ callers })};`);
    await expect(deploy(true)).rejects.toThrow(/rebuild.*reports/i);
    await expect(prepareDeployArtifact(root)).rejects.toThrow(/rebuild.*reports/i);
  }
  expect(preflight).not.toHaveBeenCalled();
  expect(upload).not.toHaveBeenCalled();

  await writeFile(join(root, 'void.config.ts'), files['void.config.ts']);
  await deploy(true);
  expect(upload.mock.calls[0][0].manifest.appCallSocketRoutes).toMatchObject([
    { apps: ['reports'] },
  ]);
}, 120_000);

it('can restrict HTTP callers without rebuilding', async () => {
  const both =
    "export const allowApps = ['dashboard', 'reports'];\nexport const GET = () => new Response('ok');\n";
  await writeProject({
    'routes/api.ts': both,
    'staged/api.ts': both,
    'routes/feed.ws.ts': room(''),
    'staged/feed.ws.ts': room(''),
  });
  await buildWorker();
  const redeploy = async (callers: string) => {
    upload.mockClear();
    requireCapability.mockClear();
    await writeFile(join(root, 'void.config.ts'), `export default { ${callers} };`);
    const printed = await deploy(true);
    const { manifest } = upload.mock.calls[0][0];
    const { artifact } = await prepareDeployArtifact(root);
    expect(artifact.manifest).toMatchObject({ version: manifest.version });
    expect([artifact.manifest.callers, artifact.manifest.appCallRoutes]).toEqual([
      manifest.callers,
      manifest.appCallRoutes,
    ]);
    expect(validateManifestShape(manifest)).toBeNull();
    return { manifest, printed };
  };

  const same = await redeploy("callers: { dashboard: 'dashboard', reports: 'reports' }");
  expect(same.printed).toContain('reports');

  // Removed, and its name given to another project: the Worker still knows it as the old one.
  for (const callers of [
    "callers: { dashboard: 'dashboard' }",
    "callers: { dashboard: 'dashboard', reports: 'other-reports' }",
  ]) {
    const { manifest, printed } = await redeploy(callers);
    expect(manifest.callers).toEqual({ dashboard: { project: 'dashboard' } });
    expect(manifest.appCallRoutes).toMatchObject([{ pattern: '/api', apps: ['dashboard'] }]);
    expect(manifest.appCallSocketRoutes).toBeUndefined();
    expect(printed).toContain('Called by  dashboard');
    expect(printed).not.toContain('reports');
  }

  const none = await redeploy('');
  expect(none.manifest.callers).toBeUndefined();
  expect(none.manifest.appCallRoutes).toBeUndefined();
  expect(none.printed).not.toContain('Called by');
  expect(requireCapability).not.toHaveBeenCalledWith('appCallSockets', expect.anything());
}, 120_000);

it('checks the selected Worker for WebSocket support when skipping the build', async () => {
  const plain = room('');
  await writeProject({ 'routes/feed.ws.ts': plain, 'staged/feed.ws.ts': plain });
  await buildWorker();
  await writeFile(join(root, 'routes/feed.ws.ts'), room("export const allowApps = ['reports'];"));
  requireCapability.mockImplementation(async (capability, unavailable) => {
    if (capability === 'appCallSockets') {
      throw new Error(unavailable);
    }
  });
  await deploy(true);
  expect(upload.mock.calls[0][0].manifest.appCallSocketRoutes).toBeUndefined();
  expect(requireCapability).not.toHaveBeenCalledWith('appCallSockets', expect.anything());

  // An older build with no metadata still uses the source fallback.
  await rm(join(root, 'dist/ssr.app-calls.json'));
  preflight.mockClear();
  upload.mockClear();
  await expect(deploy(true)).rejects.toThrow('void platform upgrade');
  expect(preflight).not.toHaveBeenCalled();
  expect(upload).not.toHaveBeenCalled();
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
