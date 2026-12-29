/** Stored pages behind middleware, on a Void platform: the same cases as on native Cloudflare. */
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { deployToFakePlatform } from '../../../../../packages/void/test/helpers/deploy-to-fake-platform.ts';
import { writeFileRoutingApp } from '../../../../../packages/void/test/helpers/file-routing.ts';
import {
  checkNoncePages,
  noncePagesApp,
} from '../../../../../packages/void/test/helpers/nonce-pages.ts';
import {
  checkStoredPages,
  storedPagesApp,
} from '../../../../../packages/void/test/helpers/stored-pages.ts';
import type { IsolatedPlayground } from '../../../../../test/integration-helpers.ts';
import { startDeployedApp } from './deployed-app.ts';
import type { DeployedApp } from './deployed-app.ts';

describe('stored pages on a platform', () => {
  let fixture: IsolatedPlayground;
  let deployed: DeployedApp;

  beforeAll(async () => {
    fixture = await writeFileRoutingApp('cloudflare', {
      ...storedPagesApp,
      // The platform has the store.
      cloudflare: undefined,
    });
    deployed = await startDeployedApp(fixture.root);
  }, 180_000);
  afterAll(async () => {
    await deployed?.stop();
    await fixture?.cleanup();
  });

  checkStoredPages(() => deployed);

  it("stores nothing on a name below the project's own, where middleware runs too", async () => {
    for (const name of ['ada', 'bob']) {
      const response = await deployed.below.ask('/named/below', { headers: { 'X-Name': name } });
      expect(await response.text()).toContain('render');
      expect(response.headers.get('X-ISR-Cache')).toBeNull();
      expect(response.headers.get('X-Before')).toBe(name);
    }
    const own = await deployed.ask('/named/below', { headers: { 'X-Name': 'ada' } });
    await own.text();
    expect(own.headers.get('X-ISR-Cache')).toBe('MISS');
  });

  it('stores a page that a fallback rule leads to where no middleware runs', async () => {
    const first = await deployed.ask('/any/b');
    const page = await first.text();
    const second = await deployed.ask('/any/b');
    expect(second.headers.get('X-ISR-Cache')).toBe('HIT');
    expect(await second.text()).toBe(page);
  });

  it('says at the deploy that middleware runs for stored pages', () => {
    const output = stripVTControlCharacters(deployed.sent.output).replaceAll(/\s+/g, ' ');
    expect(output).toContain('also run for 17 stored pages, and each one starts the app.');
  });

  it('warns when the platform is too old to run middleware for stored pages', async () => {
    const { output } = await deployToFakePlatform(fixture.root, {
      filesFirst: false,
      skipBuild: true,
    });
    const text = stripVTControlCharacters(output).replaceAll(/[\s│]+/g, ' ');
    // The 16 that middleware/ covers, and the three with a check of their own.
    expect(text).toContain('sends 20 stored pages without running middleware, checks included.');
    expect(text).not.toContain('each one starts the app');
  }, 60_000);

  it('goes by the middleware in the build when the files change after it', async () => {
    const built = deployed.sent.manifest.pageMiddleware;
    expect(built).toContainEqual(['/gate/**', '/greeted/**']);
    await rm(join(fixture.root, 'middleware/04.gate.ts'));
    await writeFile(
      join(fixture.root, 'middleware/01.name.ts'),
      'export default (c, next) => next();',
    );
    const again = await deployToFakePlatform(fixture.root, { filesFirst: true, skipBuild: true });
    expect(again.manifest.pageMiddleware).toEqual(built);
    expect(again.output).toContain('middleware/04.gate.ts');
    // An app that an older Void built takes no stored pages.
    await rm(join(fixture.root, 'dist/ssr.middleware.json'));
    const older = await deployToFakePlatform(fixture.root, { filesFirst: true, skipBuild: true });
    expect(older.manifest).not.toHaveProperty('pageMiddleware');
  }, 60_000);
});

describe('stored pages and nonces on a platform', () => {
  let fixture: IsolatedPlayground;
  let deployed: DeployedApp;

  beforeAll(async () => {
    fixture = await writeFileRoutingApp('cloudflare', { ...noncePagesApp, cloudflare: undefined });
    deployed = await startDeployedApp(fixture.root);
  }, 180_000);
  afterAll(async () => {
    await deployed?.stop();
    await fixture?.cleanup();
  });

  checkNoncePages(() => deployed, 'STALE');
});
