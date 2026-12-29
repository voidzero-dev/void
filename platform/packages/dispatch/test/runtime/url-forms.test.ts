/** Every URL that leads to a file, on a Void platform: the tables of Cloudflare and Node.js. */
import { afterAll, beforeAll, describe } from 'vite-plus/test';
import {
  checkFileRouting,
  writeFileRoutingApp,
} from '../../../../../packages/void/test/helpers/file-routing.ts';
import {
  htmlModes,
  leftOutUrls,
  namedUrls,
} from '../../../../../packages/void/test/helpers/url-forms.ts';
import { execFileAsync } from '../../../../../test/child-process.ts';
import type { IsolatedPlayground } from '../../../../../test/integration-helpers.ts';
import { startDeployedApp } from './deployed-app.ts';
import type { DeployedApp } from './deployed-app.ts';

const REUSED = 'vp build and void deploy --skip-build';

describe.each([
  // A platform has no such setting, so its own build leaves it out.
  ['void deploy', 'none', 'auto-trailing-slash'] as const,
  // This build was checked with the setting, so the platform has to follow it.
  ...htmlModes.map((mode) => [REUSED, mode, mode] as const),
])('every URL of a file after %s with %s', (command, authored, applied) => {
  describe.each([
    ['that middleware and rules name', namedUrls],
    ['that middleware leaves out', leftOutUrls],
  ] as const)('%s', (_name, table) => {
    let fixture: IsolatedPlayground;
    let deployed: DeployedApp;
    beforeAll(async () => {
      fixture = await writeFileRoutingApp('cloudflare', table.app(authored));
      const skipBuild = command === REUSED;
      if (skipBuild) {
        await execFileAsync('vp', ['build'], { cwd: fixture.root, stdio: 'pipe', timeout: 60_000 });
      }
      deployed = await startDeployedApp(fixture.root, { skipBuild });
    }, 180_000);
    afterAll(async () => {
      await deployed?.stop();
      await fixture?.cleanup();
    });

    checkFileRouting(table.cases(applied), () => deployed, 'production');
  });
});
