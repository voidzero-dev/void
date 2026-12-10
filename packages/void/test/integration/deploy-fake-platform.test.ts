import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test';
import { runDeploy } from '../../src/cli/deploy.ts';
import { savePlatformConnection } from '../../src/cli/platform-registry.ts';
import { captureOutput } from '../helpers/cli-command.ts';
import { startFakePlatform, successScenario } from '../helpers/fake-platform.ts';
import type { FakePlatform } from '../helpers/fake-platform.ts';

let root: string;
let home: string;
let platform: FakePlatform | undefined;
let output: ReturnType<typeof captureOutput>;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'void-fake-platform-app-'));
  home = mkdtempSync(join(tmpdir(), 'void-fake-platform-home-'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('VOID_PLATFORM_REGISTRY_DIR', join(home, 'registry'));
  vi.stubEnv('VOID_TOKEN', 'fake-token');
  output = captureOutput();
});

afterEach(async () => {
  output.restore();
  await platform?.close();
  platform = undefined;
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

it('deploys a static site to the fake platform', async () => {
  // A hundredth of the scenario's real-time pacing.
  platform = await startFakePlatform({ scenario: successScenario(), timeScale: 0.01 });
  vi.stubEnv('VOID_API_URL', platform.url);
  savePlatformConnection({
    accountId: null,
    apiUrl: platform.url,
    applicationDomain: 'void.test',
    displayName: 'Fake platform',
    installationId: null,
    kind: 'connected',
    proxyUrl: platform.url,
  });
  mkdirSync(join(root, '.void'));
  writeFileSync(
    join(root, '.void', 'project.json'),
    JSON.stringify({
      projectId: platform.projectId,
      slug: platform.projectSlug,
      platformUrl: platform.url,
    }),
  );
  const site = join(root, 'site');
  mkdirSync(site);
  for (let index = 0; index < 6; index++) {
    writeFileSync(join(site, `page-${index}.html`), `<h1>Page ${index}</h1>\n`);
  }

  await runDeploy(root, { dir: site, skipBuild: true });

  const shown = stripVTControlCharacters(output.output());
  expect(shown).toContain('Successfully deployed');
  expect(shown).toContain('https://react-pages.void.test');
  const paths = new Set(platform.requests);
  expect(paths).toContain(`POST /projects/${platform.projectId}/deploy/preflight`);
  expect(paths).toContain(`POST /projects/${platform.projectId}/deploy/upload-urls`);
  expect(paths).toContain(`POST /projects/${platform.projectId}/deploy`);
  expect([...paths].some((request) => request.startsWith('PUT /__r2/assets/'))).toBe(true);
});
