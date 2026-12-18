import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { DEPLOY_UPLOAD_URLS_BATCH_LIMIT } from '@void/deploy-core';
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test';
import { pathExists } from '../../../../test/path-exists.ts';
import { deployTimingsPath, readDeployHistory } from '../../src/cli/deploy-timings.ts';
import { runDeploy } from '../../src/cli/deploy.ts';
import { savePlatformConnection } from '../../src/cli/platform-registry.ts';
import { string } from '../../src/runtime/env/helpers.ts';
import { defineEnv } from '../../src/runtime/env/public.ts';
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
): Promise<{ fake: FakePlatform; site: string }> {
  // A hundredth of the scenario's real-time pacing.
  const fake = await startFakePlatform({ scenario, timeScale: 0.01 });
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
  const site = join(root, 'site');
  await mkdir(site);
  for (let index = 0; index < 6; index++) {
    await writeFile(join(site, `page-${index}.html`), `<h1>Page ${index}</h1>\n`);
  }
  return { fake, site };
}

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
  // The fixture env.ts only has to exist: the test registers the schema with defineEnv.
  defineEnv({ STRIPE_KEY: string() });
  const build = `node -e "require('node:fs').writeFileSync('built', '')"`;
  for (const [path, content] of Object.entries({
    ...files,
    'void.config.ts': `export default ${JSON.stringify({ database: 'pg', inference: { build } })};`,
    'env.ts': 'export default {};\n',
    'routes/index.ts': "import 'void/db';\nexport const GET = () => 'ok';\n",
  })) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }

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

/** An env.ts that requires STRIPE_KEY, or gives it a default. */
function stripeKeyEnv(defaulted: boolean): string {
  const runtime = (file: string) =>
    JSON.stringify(pathToFileURL(join(import.meta.dirname, '../../src/runtime/env', file)).href);
  return [
    `import { defineEnv } from ${runtime('public.ts')};`,
    `import { string } from ${runtime('helpers.ts')};`,
    `export default defineEnv({ STRIPE_KEY: ${defaulted ? "string().default('dev')" : 'string()'} });`,
  ].join('\n');
}

it.each([
  { app: 'a Void app', change: 'generates env.ts', files: VOID_APP_FILES },
  { app: 'an Astro app', change: 'generates env.ts', files: ASTRO_APP_FILES },
  { app: 'a Void app', change: 'makes a defaulted key required', files: VOID_APP_FILES },
  { app: 'an Astro app', change: 'makes a defaulted key required', files: ASTRO_APP_FILES },
])(
  'stops $app before the upload when its build $change and a secret is missing',
  async ({ change, files }) => {
    const { fake } = await linkFakePlatform(successScenario());
    const generated = change === 'generates env.ts';
    await writeFile(join(root, 'build-env.ts'), stripeKeyEnv(false));
    const build = `node -e "require('node:fs').copyFileSync('build-env.ts', 'env.ts')"`;
    for (const [path, content] of Object.entries({
      ...files,
      'void.config.ts': `export default ${JSON.stringify({ inference: { build } })};`,
      ...(!generated && { 'env.ts': stripeKeyEnv(true) }),
    })) {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await writeFile(join(root, path), content);
    }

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
  for (const [path, content] of Object.entries({
    'package.json': '{"name":"static-app"}',
    'void.config.ts': `export default ${JSON.stringify({ output: 'static', database: 'pg' })};`,
    'env.ts': 'export default {};\n',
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
  })) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
}

it('deploys a fully prerendered static-output app without checking Worker secrets', async () => {
  const { fake } = await linkFakePlatform(successScenario());
  // No Worker ships, so a required server key has nothing to configure.
  defineEnv({ STRIPE_KEY: string() });
  await writeStaticOutputApp();

  await runDeploy(root, { skipBuild: true });

  expect(stripVTControlCharacters(output.output())).toContain('Successfully deployed');
  expect(fake.requests).not.toContain(`GET /projects/${fake.projectId}/secrets`);
  // Prerendering starts a local Worker runtime.
}, 30_000);

it('stops a static-output app with a Worker on a missing secret before it sets up Hyperdrive', async () => {
  const { fake } = await linkFakePlatform(successScenario());
  defineEnv({ STRIPE_KEY: string() });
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
