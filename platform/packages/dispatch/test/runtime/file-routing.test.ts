/**
 * The shared table of who answers a URL, on a Void platform: the same requests and the same answers as
 * on native Cloudflare and Node.js.
 */
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import {
  buildFilePolicy,
  checked,
  checkFileRouting,
  excluded,
  manyChecked,
  manyRules,
  mixed,
  notFoundPage,
  prerendered,
  rewritten,
  singlePage,
  sockets,
  trailingSlash,
  withPages,
  writeFileRoutingApp,
} from '../../../../../packages/void/test/helpers/file-routing.ts';
import type { IsolatedPlayground } from '../../../../../test/integration-helpers.ts';
import { startDeployedApp } from './deployed-app.ts';
import type { DeployedApp } from './deployed-app.ts';

describe.each([
  ['files, routes and pages', mixed],
  ['files behind a route', checked],
  ['pages with trailingSlash', trailingSlash],
  ['a single-page app', singlePage],
  ['an app with a not-found page', withPages],
  ['an app with 404 pages', notFoundPage],
  ['middleware that leaves out paths', excluded],
  ['rewrites to files', rewritten],
  ['files at the URL of a WebSocket route', sockets],
  ['pages that the build renders', prerendered],
  ['many files behind a check', manyChecked],
  ['many header rules', manyRules],
] as const)('%s on a platform', (_name, { app, cases }) => {
  let fixture: IsolatedPlayground;
  let deployed: DeployedApp;

  beforeAll(async () => {
    fixture = await writeFileRoutingApp('cloudflare', app);
    deployed = await startDeployedApp(fixture.root);
  }, 180_000);
  afterAll(async () => {
    await deployed?.stop();
    await fixture?.cleanup();
  });

  checkFileRouting(cases, () => deployed, 'production');

  describe("on a name below the project's own", () => {
    checkFileRouting(cases, () => deployed.below, 'production');

    it('gives a strict policy to an answer of the platform, and none to a file', async () => {
      const policies = await Promise.all(
        [
          '/assets/gone.js',
          ...cases
            .filter(({ body }) => body === 'file robots')
            .slice(0, 1)
            .map(({ path }) => path),
        ].map(async (path) => {
          const response = await deployed.below.ask(path);
          await response.text();
          return response.headers.get('Content-Security-Policy');
        }),
      );
      expect(policies[0]).toContain('sandbox');
      expect(policies[1] ?? null).toBeNull();
    });
  });

  it('keeps the files of the build for a year unless a rule says otherwise', async () => {
    const files = await readdir(join(fixture.root, 'dist/client/assets')).catch(() => []);
    for (const script of files.filter((file) => /\.(?:js|svg)$/.test(file))) {
      const first = await deployed.ask(`/assets/${script}`);
      await first.text();
      expect(first.headers.get('Cache-Control'), script).toBe(buildFilePolicy(script));
      const again = await deployed.ask(`/assets/${script}`, {
        headers: { 'If-None-Match': first.headers.get('ETag')! },
      });
      expect(again.status, script).toBe(304);
    }
  });
});
