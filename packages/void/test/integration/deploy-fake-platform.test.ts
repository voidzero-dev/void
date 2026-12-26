import { createHash } from 'node:crypto';
// The preflight hook is synchronous, so its edit lands before the answer.
import { writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { Server } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { ASSET_SEGMENT_TARGET_BYTES, DEPLOY_UPLOAD_URLS_BATCH_LIMIT } from '@void/deploy-core';
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test';
import { pathExists } from '../../../../test/path-exists.ts';
import { PlatformClient } from '../../src/cli/client.ts';
import { deployTimingsPath, readDeployHistory } from '../../src/cli/deploy-timings.ts';
import { runDeploy } from '../../src/cli/deploy.ts';
import { Buffer } from '../../src/cli/node-buffer.ts';
import { savePlatformConnection } from '../../src/cli/platform-registry.ts';
import { captureOutput } from '../helpers/cli-command.ts';
import {
  conflictScenario,
  slowStepScenario,
  durableSnapshotScenario,
  stallScenario,
  startFakePlatform,
  successScenario,
} from '../helpers/fake-platform.ts';
import type { FakePlatform, FakePlatformScenario } from '../helpers/fake-platform.ts';
import { isolateVoidHome } from '../helpers/temp-void-home.ts';

vi.mock('../../src/cli/void-home.ts', () => import('../helpers/temp-void-home.ts'));
isolateVoidHome();

let root: string;
let platform: FakePlatform | undefined;
let output: ReturnType<typeof captureOutput>;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'void-fake-platform-app-'));
  vi.stubEnv('VOID_TOKEN', 'fake-token');
  output = captureOutput();
});

afterEach(async () => {
  output.restore();
  await platform?.close();
  platform = undefined;
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

/** Start the fake platform, link the app to it and return it with the site folder to deploy. */
async function linkFakePlatform(
  scenario: FakePlatformScenario,
  { onPreflight }: { onPreflight?: (site: string) => void } = {},
): Promise<{ fake: FakePlatform; site: string }> {
  const site = join(root, 'site');
  // A hundredth of the scenario's real-time pacing.
  const fake = await startFakePlatform({
    scenario,
    timeScale: 0.01,
    onPreflight: () => onPreflight?.(site),
  });
  platform = fake;
  vi.stubEnv('VOID_API_URL', fake.url);
  savePlatformConnection({
    accountId: null,
    apiUrl: fake.url,
    applicationDomain: 'void.test',
    displayName: 'Fake platform',
    installationId: null,
    kind: 'connected',
    proxyUrl: fake.url,
  });
  await mkdir(join(root, '.void'));
  await writeFile(
    join(root, '.void', 'project.json'),
    JSON.stringify({
      projectId: fake.projectId,
      slug: fake.projectSlug,
      platformUrl: fake.url,
    }),
  );
  await mkdir(site);
  for (let index = 0; index < 6; index++) {
    await writeFile(join(site, `page-${index}.html`), `<h1>Page ${index}</h1>\n`);
  }
  return { fake, site };
}

it('gives each fake platform an address of its own, also when a port comes up again', async () => {
  const visit = async () => {
    const fake = await startFakePlatform({ scenario: successScenario() });
    await new PlatformClient('fake-token', { apiUrl: fake.url }).getProject(fake.projectId);
    await fake.close();
    return fake;
  };
  const earlier = await visit();
  // Only the first call, so the one inside is the real one.
  const again = vi.spyOn(Server.prototype, 'listen').mockImplementationOnce(function (
    this: Server,
    ...args: Array<unknown>
  ) {
    const { port, hostname: host } = new URL(earlier.url);
    return this.listen({ port: Number(port), host }, args.at(-1) as () => void);
  });
  const later = await visit().finally(() => again.mockRestore());
  // The CLI remembers the earlier one, so at its address it wouldn't ask what this one supports.
  expect(later.requests).toEqual([
    'GET /.well-known/void-platform',
    `GET /projects/${later.projectId}`,
  ]);
  expect(later.url).not.toBe(earlier.url);
});

it('deploys a static site to the fake platform', async () => {
  const { fake, site } = await linkFakePlatform(successScenario());

  await runDeploy(root, { dir: site, skipBuild: true });

  const shown = stripVTControlCharacters(output.output());
  expect(shown).toContain('Successfully deployed');
  expect(shown).toContain('https://react-pages.void.test');
  // The target comes first, with the numbered steps right below it.
  const [target, next] = shown.split('\n');
  expect(target).toBe(`${fake.projectSlug} → Fake platform`);
  expect(next).toMatch(/^\S+ 1\/4 Checking for changes/);
  // The summary shows these counts.
  expect(shown).not.toContain('Checked for changes');
  expect(shown).not.toMatch(/Skipping \d+ unchanged/);
  const paths = new Set(fake.requests);
  expect(paths).toContain(`POST /projects/${fake.projectId}/deploy/preflight`);
  expect(paths).toContain(`POST /projects/${fake.projectId}/deploy/upload-urls`);
  expect(paths).toContain(`POST /projects/${fake.projectId}/deploy`);
  expect([...paths].some((request) => request.startsWith('PUT /__r2/assets/'))).toBe(true);
  // A platform without asset segments gets the per-asset protocol.
  expect(fake.preflightRequests[0]).not.toHaveProperty('assetSegments');
  expect(fake.segmentPuts).toEqual([]);
});

/** The SHA-256 of the segment holding `names` in `site`: their bytes in this order. */
async function segmentSha256(site: string, names: Array<string>): Promise<string> {
  const hash = createHash('sha256');
  for (const name of names) {
    hash.update(await readFile(join(site, name)));
  }
  return hash.digest('hex');
}

const segmentScenario = (): FakePlatformScenario => ({
  ...successScenario(),
  firstDeploy: true,
  uploadDelayMs: 0,
  assetSegments: true,
});

it('uploads assets in bundles to a platform that stores segments', async () => {
  const { fake, site } = await linkFakePlatform(segmentScenario());
  // Larger than a segment, so it is a segment of its own.
  await writeFile(join(site, 'video.mp4'), Buffer.alloc(ASSET_SEGMENT_TARGET_BYTES + 1, 7));
  // The same bytes as page-0.html, so they are uploaded once.
  await writeFile(join(site, 'twin.html'), '<h1>Page 0</h1>\n');

  await runDeploy(root, { dir: site, skipBuild: true });

  expect(stripVTControlCharacters(output.output())).toContain('Successfully deployed');
  expect(fake.preflightRequests).toMatchObject([{ assetSegments: true }]);
  expect(fake.requests).toContain(`POST /projects/${fake.projectId}/deploy/asset-segment-urls`);
  expect(fake.requests).not.toContain(`POST /projects/${fake.projectId}/deploy/upload-urls`);
  expect(fake.requests.some((request) => request.startsWith('PUT /__r2/assets/'))).toBe(false);
  // The pages fill one segment in path order; the fake checked each body against its key.
  const pages = Array.from({ length: 6 }, (_, index) => `page-${index}.html`);
  expect(fake.segmentPuts).toHaveLength(2);
  expect(fake.segmentPuts).toEqual(
    expect.arrayContaining([
      {
        key: expect.any(String),
        sha256: await segmentSha256(site, pages),
        status: 200,
        size: expect.any(Number),
      },
      {
        key: expect.any(String),
        sha256: await segmentSha256(site, ['video.mp4']),
        status: 200,
        size: ASSET_SEGMENT_TARGET_BYTES + 1,
      },
    ]),
  );
});

it('uploads two segments of the same bytes declared as different assets', async () => {
  const { fake, site } = await linkFakePlatform(segmentScenario());
  // Byte-identical files with different extensions are different assets, and each is larger
  // than a segment, so they are two segments of the same bytes in one request.
  const model = Buffer.alloc(ASSET_SEGMENT_TARGET_BYTES + 1, 9);
  await writeFile(join(site, 'model.bin'), model);
  await writeFile(join(site, 'model.onnx'), model);

  await runDeploy(root, { dir: site, skipBuild: true });

  const sha256 = createHash('sha256').update(model).digest('hex');
  const twins = fake.segmentPuts.filter((put) => put.sha256 === sha256);
  expect(twins).toHaveLength(2);
  expect(twins.map((put) => put.status)).toEqual([200, 200]);
  expect(new Set(twins.map((put) => put.key)).size).toBe(2);
});

it('packs the same assets into the same segments, so a second deploy uploads none', async () => {
  const { fake, site } = await linkFakePlatform(segmentScenario());

  await runDeploy(root, { dir: site, skipBuild: true });
  await runDeploy(root, { dir: site, skipBuild: true });

  const presigns = fake.requests.filter(
    (request) => request === `POST /projects/${fake.projectId}/deploy/asset-segment-urls`,
  );
  expect(presigns).toHaveLength(2);
  expect(fake.segmentPuts).toHaveLength(1);
});

it.each<[string, FakePlatformScenario]>([
  ['in bundles', segmentScenario()],
  ['one at a time', { ...successScenario(), firstDeploy: true, uploadDelayMs: 0 }],
])('fails the deploy when an asset changes after it was hashed (%s)', async (_case, scenario) => {
  const { fake, site } = await linkFakePlatform(scenario, {
    onPreflight: (dir) => writeFileSync(join(dir, 'page-3.html'), '<h1>Edited</h1>\n'),
  });

  await expect(runDeploy(root, { dir: site, skipBuild: true })).rejects.toThrow(
    'deploy: The asset /page-3.html changed on disk during the deploy',
  );
  expect(fake.segmentPuts).toEqual([]);
  expect(fake.deployRequests).toEqual([]);
});

// The frameworks take two paths: TanStack Start deploys like a Void app, Astro through its own build.
// `dir` is a third, publishing a folder of either as a static site.
it.each(
  ['@tanstack/react-start', 'astro'].flatMap((dependency) =>
    [{ apps: { inbox: { project: 'inbox-prod' } } }, { callers: { inbox: 'inbox-prod' } }].flatMap(
      (config) =>
        [{}, { skipBuild: true }, { dir: 'site' }, { projectSlug: 'new-app' }].map(
          (options) => [dependency, config, options] as const,
        ),
    ),
  ),
)('refuses %s with %j on a deploy with %j', async (dependency, config, options) => {
  const { fake } = await linkFakePlatform(successScenario());
  // An earlier build, for `skipBuild` to upload.
  await mkdir(join(root, 'dist', 'server'), { recursive: true });
  await mkdir(join(root, 'dist', 'client'));
  await writeFile(
    join(root, 'dist', 'server', 'entry.mjs'),
    'export default { fetch: () => new Response("built") };',
  );
  await writeFile(join(root, 'dist', 'client', 'index.html'), '<h1>Built</h1>');
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({ name: 'fwapp', dependencies: { [dependency]: '1.0.0' } }),
  );
  await writeFile(
    join(root, 'void.json'),
    JSON.stringify({ ...config, inference: { build: 'node -e ""' } }),
  );

  await expect(runDeploy(root, options)).rejects.toThrow(
    'apps and callers are currently supported in Void apps only',
  );
  // Reads only: no project created, nothing provisioned or uploaded.
  expect(fake.requests.filter((request) => !request.startsWith('GET '))).toEqual([]);
});

it('uploads more assets than the platform presigns in one request', async () => {
  const { fake, site } = await linkFakePlatform({
    ...successScenario(),
    firstDeploy: true,
    uploadDelayMs: 0,
  });
  const count = DEPLOY_UPLOAD_URLS_BATCH_LIMIT + 1;
  await Promise.all(
    Array.from({ length: count }, (_, index) =>
      writeFile(join(site, `icon-${index}.svg`), `<svg id="${index}"/>\n`),
    ),
  );

  await runDeploy(root, { dir: site, skipBuild: true });

  expect(stripVTControlCharacters(output.output())).toContain('Successfully deployed');
  const presigns = fake.requests.filter(
    (request) => request === `POST /projects/${fake.projectId}/deploy/upload-urls`,
  );
  expect(presigns).toHaveLength(2);
  const puts = fake.requests.filter((request) => request.startsWith('PUT /__r2/assets/'));
  // The 6 pages the helper writes, plus the icons.
  expect(puts).toHaveLength(count + 6);
  // Writing, hashing and uploading 5,000 files takes several seconds.
}, 60_000);

it("keeps each successful deploy's phase times for the next estimate", async () => {
  const { fake, site } = await linkFakePlatform(successScenario());

  await runDeploy(root, { dir: site, skipBuild: true });
  await runDeploy(root, { dir: site, skipBuild: true });

  const runs = readDeployHistory(`${fake.url}#${fake.projectId}`);
  expect(runs).toHaveLength(2);
  // --skip-build leaves the build out, so it does not count as a 0s build.
  expect(Object.keys(runs[0].phases)).toEqual(['check', 'package', 'upload', 'platform']);
});

it('explains which deployment is in the way when it cannot ask', async () => {
  // Tests run without a terminal on stdin, as CI does.
  const { site } = await linkFakePlatform(conflictScenario(undefined));

  const failure = runDeploy(root, { dir: site, skipBuild: true });

  await expect(failure).rejects.toThrow(
    /Another deployment of this project is running: dpl_fakerunning1 \(4f9c2e1\), uploading, started 3 min ago\./,
  );
  await expect(failure).rejects.toThrow('`void project cancel dpl_fakerunning1`');
});

it('warns when the executor goes quiet and names the step that failed', async () => {
  const { site } = await linkFakePlatform(stallScenario());

  await expect(runDeploy(root, { dir: site, skipBuild: true })).rejects.toThrow(
    /The database connection closed during a transaction, so it was rolled back\nCaused by: Connection terminated unexpectedly/,
  );

  // Without a terminal, long lines wrap at 80 columns.
  const shown = stripVTControlCharacters(output.output()).replaceAll(/\s+/g, ' ');
  expect(shown).toMatch(
    /has not heard from the platform's executor for \d+s \(last step: uploading the Worker to Cloudflare\)/,
  );
  expect(shown).toContain('Deploy failed while running migrations');
  // A failed deploy says nothing about how long the next one takes.
  expect(await pathExists(deployTimingsPath())).toBe(false);
});

it('says when the platform saves a release snapshot before the Worker upload', async () => {
  const { site } = await linkFakePlatform(durableSnapshotScenario());

  await runDeploy(root, { dir: site, skipBuild: true });

  const shown = stripVTControlCharacters(output.output());
  expect(shown).toContain('Saving a release snapshot of 120 modules');
  expect(shown).toContain('Successfully deployed');
});

it('does not warn about a long step while the executor reports', async () => {
  const { site } = await linkFakePlatform(slowStepScenario());

  await runDeploy(root, { dir: site, skipBuild: true });

  const shown = stripVTControlCharacters(output.output());
  expect(shown).toContain('Successfully deployed');
  expect(shown).not.toContain('has not heard');
  expect(shown).not.toContain('has not reported');
});

it.each([
  { name: 'detected from a root index.html', dir: undefined },
  { name: 'passed as --dir .', dir: '.' },
])(
  'refuses to publish the project root $name before it creates or builds anything',
  async ({ dir }) => {
    const { fake } = await linkFakePlatform(successScenario());
    await writeFile(join(root, 'index.html'), '<h1>Home</h1>\n');
    await mkdir(join(root, '.git'));
    await writeFile(join(root, '.git', 'config'), '[remote "origin"]\n');

    await expect(runDeploy(root, { dir, skipBuild: true })).rejects.toThrow(
      /is the project root .*void deploy --dir public/s,
    );

    // Only the reads that check deploy access come first, so a reader still learns that before
    // anything about the app.
    expect(fake.requests).toEqual([
      'GET /.well-known/void-platform',
      `GET /projects/${fake.projectId}`,
    ]);
  },
);

it('refuses to publish the project root before it creates the project a CI deploy names', async () => {
  const { fake } = await linkFakePlatform(successScenario());
  await writeFile(join(root, 'index.html'), '<h1>Home</h1>\n');

  await expect(runDeploy(root, { projectSlug: 'new-site', skipBuild: true })).rejects.toThrow(
    /is the project root/,
  );

  expect(fake.requests).toEqual(['GET /.well-known/void-platform', 'GET /projects/resolve']);
});

it('never publishes repository data or local secrets from a static output folder', async () => {
  const { fake, site } = await linkFakePlatform(successScenario());
  const secrets = [
    '.git/config',
    'docs/.git/HEAD',
    '.dev.vars',
    '.dev.vars.staging',
    '.env.local',
    '.envrc',
    '.env-prod',
    '.npmrc',
    '.yarnrc',
    '.yarnrc.yml',
  ];
  await Promise.all(
    secrets.map(async (file) => {
      await mkdir(join(site, file, '..'), { recursive: true });
      await writeFile(join(site, file), 'secret\n');
    }),
  );
  // An .assetsignore can't opt these files back in.
  await writeFile(join(site, '.assetsignore'), '!.dev.vars\n!.npmrc\n!.git/config\n');

  await runDeploy(root, { dir: site, skipBuild: true });

  expect(fake.preflightAssetPaths.map((paths) => [...paths].sort())).toEqual([
    Array.from({ length: 6 }, (_, index) => `/page-${index}.html`),
  ]);
});

const runtimeEnvUrl = (file: string) =>
  JSON.stringify(pathToFileURL(join(import.meta.dirname, '../../src/runtime/env', file)).href);
const ENV_IMPORTS = [
  `import { defineEnv } from ${runtimeEnvUrl('public.ts')};`,
  `import { string, url } from ${runtimeEnvUrl('helpers.ts')};`,
].join('\n');

/** An env.ts that registers `schema`, an expression over `string()` and what `imports` adds. */
function envFile(schema: string, imports = ''): string {
  return `${ENV_IMPORTS}\n${imports}\nexport default defineEnv(${schema});\n`;
}

async function writeAppFiles(files: Record<string, string>): Promise<void> {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
}

/** A Void app and an Astro app, with the output their builds leave behind. */
const VOID_APP_FILES = {
  'package.json': '{"name":"pg-app"}',
  'dist/ssr/index.js': 'export default { fetch() { return new Response("ok"); } };',
  'dist/client/index.html': '<h1>Home</h1>',
};
const ASTRO_APP_FILES = {
  'package.json': '{"name":"pg-app","dependencies":{"astro":"*"}}',
  'dist/server/entry.mjs': 'export default { fetch() { return new Response("ok"); } };',
  'dist/client/index.html': '<h1>Home</h1>',
};

it.each([
  { app: 'a Void app', files: VOID_APP_FILES },
  { app: 'an Astro app', files: ASTRO_APP_FILES },
])('stops $app on a missing secret before it builds or sets up Hyperdrive', async ({ files }) => {
  const { fake } = await linkFakePlatform(successScenario());
  const build = `node -e "require('node:fs').writeFileSync('built', '')"`;
  await writeAppFiles({
    ...files,
    'void.config.ts': `export default ${JSON.stringify({ database: 'pg', inference: { build } })};`,
    'env.ts': envFile('{ STRIPE_KEY: string() }'),
    'routes/index.ts': "import 'void/db';\nexport const GET = () => 'ok';\n",
  });

  await expect(runDeploy(root)).rejects.toThrow('env.ts schema is not satisfied');

  const errors = stripVTControlCharacters(output.errors());
  expect(errors).toContain('Missing required env vars:');
  expect(errors).toContain('• STRIPE_KEY');
  expect(await pathExists(join(root, 'built'))).toBe(false);
  expect(fake.requests).toContain(`GET /projects/${fake.projectId}/secrets`);
  // Hyperdrive setup starts by reading the project's resources.
  expect(fake.requests).not.toContain(`GET /projects/${fake.projectId}/resources`);
  expect(fake.requests).not.toContain(`POST /projects/${fake.projectId}/database`);
});

it.each([
  {
    problem: 'a client value the build shell lacks',
    env: envFile('{ VITE_TITLE: string() }'),
    printed: 'Env validation failed:\n  Missing required env vars:\n    • VITE_TITLE\n',
    thrown: 'deploy: Aborting because env.ts schema is not satisfied.',
  },
  {
    problem: 'an invalid client value',
    env: envFile('{ VITE_API: url() }'),
    printed:
      'Env validation failed:\n  Invalid env vars:\n    • VITE_API: Expected a valid URL, got "<redacted>"\n',
    thrown: 'deploy: Aborting because env.ts schema is not satisfied.',
  },
  {
    problem: 'a server key in worker.vars',
    env: envFile('{ PUBLIC_MODE: string() }'),
    printed: '',
    thrown: 'env: Server env keys cannot be Worker plaintext vars: PUBLIC_MODE.',
  },
  {
    problem: 'an env.ts that throws',
    env: "throw new Error('No region is set');\n",
    printed: '',
    thrown: "env.ts': 'No region is set'.",
  },
])('stops on $problem before the build', async ({ env, printed, thrown }) => {
  await linkFakePlatform(successScenario());
  vi.stubEnv('VITE_TITLE', undefined);
  vi.stubEnv('VITE_API', 'not a url');
  await writeAppFiles({
    ...VOID_APP_FILES,
    'env.ts': env,
    'void.config.ts': `export default ${JSON.stringify({
      worker: { vars: { PUBLIC_MODE: 'on' } },
      inference: { build: `node -e "require('node:fs').writeFileSync('built', '')"` },
    })};`,
  });

  await expect(runDeploy(root)).rejects.toThrow(thrown);

  expect(stripVTControlCharacters(output.errors())).toContain(printed);
  expect(await pathExists(join(root, 'built'))).toBe(false);
});

const CHANGED_BY_BUILD = {
  'generates env.ts': { target: 'env.ts', before: {}, after: envFile('{ STRIPE_KEY: string() }') },
  'makes a defaulted key required': {
    target: 'env.ts',
    before: { 'env.ts': envFile("{ STRIPE_KEY: string().default('dev') }") },
    after: envFile('{ STRIPE_KEY: string() }'),
  },
  'removes a default from a file env.ts imports': {
    target: 'generated.ts',
    before: {
      'env.ts': envFile('fields', "import { fields } from './generated.ts';"),
      'generated.ts': `${ENV_IMPORTS}\nexport const fields = { STRIPE_KEY: string().default('dev') };\n`,
    },
    after: `${ENV_IMPORTS}\nexport const fields = { STRIPE_KEY: string() };\n`,
  },
};

it.each(
  Object.entries(CHANGED_BY_BUILD).flatMap(([change, files]) => [
    { app: 'a Void app', change, appFiles: VOID_APP_FILES, ...files },
    { app: 'an Astro app', change, appFiles: ASTRO_APP_FILES, ...files },
  ]),
)(
  'stops $app before the upload when its build $change and a secret is missing',
  async ({ appFiles, target, before, after }) => {
    const { fake } = await linkFakePlatform(successScenario());
    const build = `node -e "require('node:fs').copyFileSync('from-build.ts', '${target}')"`;
    await writeAppFiles({
      ...appFiles,
      ...before,
      'from-build.ts': after,
      'void.config.ts': `export default ${JSON.stringify({ inference: { build } })};`,
    });

    await expect(runDeploy(root)).rejects.toThrow('env.ts schema is not satisfied');

    const errors = stripVTControlCharacters(output.errors());
    expect(errors).toContain('Missing required env vars:');
    expect(errors).toContain('• STRIPE_KEY');
    expect(fake.requests).not.toContain(`POST /projects/${fake.projectId}/deploy/upload-urls`);
    expect(fake.requests).not.toContain(`POST /projects/${fake.projectId}/deploy`);
  },
  30_000,
);

/** A static-output app with a stand-in for its built Worker, which has no extra paths to prerender. */
async function writeStaticOutputApp(files: Record<string, string> = {}): Promise<void> {
  await writeAppFiles({
    'package.json': '{"name":"static-app"}',
    'void.config.ts': `export default ${JSON.stringify({ output: 'static', database: 'pg' })};`,
    'env.ts': envFile('{ STRIPE_KEY: string() }'),
    'pages/index.vue': '<template><p>Home</p></template>\n',
    'dist/ssr/index.js': 'export default { fetch() { return Response.json({ paths: [] }); } };',
    'dist/ssr/wrangler.json': JSON.stringify({
      name: 'static-app',
      main: 'index.js',
      compatibility_date: '2026-01-01',
    }),
    'dist/client/index.html': '<h1>Home</h1>',
    'dist/client/404.html': '<h1>Not found</h1>',
    ...files,
  });
}

it('deploys a fully prerendered static-output app without checking Worker secrets', async () => {
  const { fake } = await linkFakePlatform(successScenario());
  // No Worker ships, so a required server key has nothing to configure.
  await writeStaticOutputApp();

  await runDeploy(root, { skipBuild: true });

  expect(stripVTControlCharacters(output.output())).toContain('Successfully deployed');
  expect(fake.requests).not.toContain(`GET /projects/${fake.projectId}/secrets`);
  // Prerendering starts a local Worker runtime.
}, 30_000);

it('stops a static-output app with a Worker on a missing secret before it sets up Hyperdrive', async () => {
  const { fake } = await linkFakePlatform(successScenario());
  // The API route keeps the Worker.
  await writeStaticOutputApp({
    'routes/api/notes.ts': "import 'void/db';\nexport const GET = () => 'ok';\n",
  });

  await expect(runDeploy(root, { skipBuild: true })).rejects.toThrow(
    'env.ts schema is not satisfied',
  );

  expect(fake.requests).toContain(`GET /projects/${fake.projectId}/secrets`);
  expect(fake.requests).not.toContain(`GET /projects/${fake.projectId}/resources`);
  expect(fake.requests).not.toContain(`POST /projects/${fake.projectId}/database`);
}, 30_000);
