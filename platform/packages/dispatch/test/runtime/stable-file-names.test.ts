/**
 * A build without a hash in any file name, on a Void platform. The files in `/assets/` can then change
 * under the same URL, so no visitor may keep them for a year or get those of an earlier deployment.
 */
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import {
  REVALIDATE,
  writeFileRoutingApp,
} from '../../../../../packages/void/test/helpers/file-routing.ts';
import type { IsolatedPlayground } from '../../../../../test/integration-helpers.ts';
import { deployEarlierApp, startDeployedApp } from './deployed-app.ts';
import type { DeployedApp } from './deployed-app.ts';

const page = 'export default function Page() { return <main>page</main>; }\n';
const names = `{ entryFileNames: 'assets/[name].js', chunkFileNames: 'assets/[name].js', assetFileNames: 'assets/[name][extname]' }`;

describe.each([
  { what: 'with a client manifest', build: '' },
  { what: 'without a client manifest', build: 'manifest: false,' },
])('a build with stable file names, $what', ({ build }) => {
  let fixture: IsolatedPlayground;
  let deployed: DeployedApp;

  beforeAll(async () => {
    fixture = await writeFileRoutingApp('cloudflare', {
      files: {
        'vite.config.ts': `import { voidReact } from '@void/react/plugin';
import { defineConfig } from 'vite-plus';
import { voidPlugin } from 'void';
export default defineConfig({
  plugins: [voidPlugin(), voidReact()],
  environments: { client: { build: { ${build} rollupOptions: { output: ${names} } } } },
});
`,
        ...(build === '' && { 'pages/index.tsx': page }),
        'routes/assets/report.ts': "export const GET = (c) => c.text('report');\n",
        'public/assets/config.json': '{"version":1}',
        'public/assets/kept.json': '{"kept":true}',
      },
      routing: {},
    });
    const replaces = await deployEarlierApp(fixture.root);
    await rm(join(fixture.root, 'public/assets/config.json'));
    deployed = await startDeployedApp(fixture.root, { replaces });
  }, 240_000);

  afterAll(async () => {
    await deployed?.stop();
    await fixture?.cleanup();
  });

  it('tells the platform that no file is fingerprinted, and names no folder', () => {
    const { assetManifest, manifest } = deployed.sent;
    expect(Object.values(assetManifest).map(({ fingerprinted }) => fingerprinted)).not.toContain(
      true,
    );
    expect(manifest.hashedAssetsPrefix).toBeUndefined();
  });

  it('sends no file that the latest deployment removed', async () => {
    const response = await deployed.ask('/assets/config.json');
    expect(await response.text()).not.toContain('version');
    expect(response.status).toBe(404);
    expect(response.headers.get('Cache-Control')).not.toContain('max-age=31536000');
  });

  it('lets browsers ask again for the files it has', async () => {
    const response = await deployed.ask('/assets/kept.json');
    expect(await response.text()).toBe('{"kept":true}');
    expect(response.headers.get('Cache-Control')).toBe(REVALIDATE);
  });

  it('lets browsers ask again on a platform from before the file list, as after a rollback', async () => {
    const older = await startDeployedApp(fixture.root, { isOlderPlatform: true, skipBuild: true });
    try {
      expect(older.sent.manifest.hashedAssetsPrefix).toBeUndefined();
      const response = await older.ask('/assets/kept.json');
      expect(await response.text()).toBe('{"kept":true}');
      expect(response.headers.get('Cache-Control')).not.toContain('max-age=31536000');
    } finally {
      await older.stop();
    }
  }, 120_000);

  it('reaches a route in the same folder', async () => {
    const response = await deployed.ask('/assets/report');
    expect([response.status, await response.text()]).toEqual([200, 'report']);
  });
});
