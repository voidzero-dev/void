/** Stored pages behind middleware, on a Void platform: the same cases as on native Cloudflare. */
import { afterAll, beforeAll, describe } from 'vite-plus/test';
import { writeFileRoutingApp } from '../../../../../packages/void/test/helpers/file-routing.ts';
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
});
