import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { DEPLOY_UPLOAD_URLS_BATCH_LIMIT } from '@void/deploy-core';
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test';
import { pathExists } from '../../../../test/path-exists.ts';
import { deployTimingsPath, readDeployHistory } from '../../src/cli/deploy-timings.ts';
import { runDeploy } from '../../src/cli/deploy.ts';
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
