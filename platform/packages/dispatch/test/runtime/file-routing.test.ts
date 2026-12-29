/**
 * The shared table of who answers a URL, on a Void platform: the same requests and the same answers as
 * on native Cloudflare and Node.js.
 */
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import {
  apiSinglePage,
  buildFilePolicy,
  buildFolders,
  checkBuildFolder,
  checked,
  checkFileRouting,
  checkStableNames,
  excluded,
  fallbacks,
  manyChecked,
  manyRules,
  mixed,
  notFoundPage,
  page,
  policies,
  prerendered,
  rewritten,
  singlePage,
  sockets,
  stableNames,
  staticSinglePage,
  trailingSlash,
  withPages,
  writeFileRoutingApp,
} from '../../../../../packages/void/test/helpers/file-routing.ts';
import { execFileAsync } from '../../../../../test/child-process.ts';
import type { IsolatedPlayground } from '../../../../../test/integration-helpers.ts';
import { EARLIER_SCRIPT, startDeployedApp } from './deployed-app.ts';
import type { DeployedApp } from './deployed-app.ts';

describe.each([
  ['files, routes and pages', mixed],
  ['files behind a route', checked],
  ['pages with trailingSlash', trailingSlash],
  ['a single-page app', singlePage],
  ['a single-page app without routes', staticSinglePage],
  ['a single-page app with an API', apiSinglePage],
  ['an app with a not-found page', withPages],
  ['an app with 404 pages', notFoundPage],
  ['middleware that leaves out paths', excluded],
  ['rewrites to files', rewritten],
  ['header rules and c.rewrite()', policies],
  ['files at the URL of a WebSocket route', sockets],
  ['pages that the build renders', prerendered],
  ['many files behind a check', manyChecked],
  ['many header rules', manyRules],
  ...fallbacks.map(([kind, table]) => [`fallbacks in ${kind}`, table] as const),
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
      const { assetConfig, hashedAssetsPrefix } = deployed.sent.manifest;
      const isAppFirst = [assetConfig?.run_worker_first].flat().includes('/**');
      // Middleware on every path answers for the folder too. An app without built files has none.
      if (hashedAssetsPrefix && isAppFirst) {
        expect(policies[0]).toBeNull();
      } else if (hashedAssetsPrefix) {
        expect(policies[0]).toContain('sandbox');
      } else {
        expect(await readdir(join(fixture.root, 'dist/client/assets')).catch(() => [])).toEqual([]);
        expect(policies[0]).toBeNull();
      }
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

describe.each([
  [['/**', '!/login'], 401, 'void deploy'],
  [['/**', '!/login'], 401, 'vp build and void deploy --skip-build'],
  [['/**', '!/assets/**'], 200, 'void deploy'],
] as const)('a script of an earlier deploy with middleware on %j', (paths, signedOut, command) => {
  let fixture: IsolatedPlayground;
  let deployed: DeployedApp;

  beforeAll(async () => {
    const guard = excluded.app.files['middleware/01.guard.ts'];
    fixture = await writeFileRoutingApp('cloudflare', {
      ...excluded.app,
      files: {
        ...excluded.app.files,
        'middleware/01.guard.ts': guard.replace(
          /export const paths = .*;/,
          `export const paths = ${JSON.stringify(paths)};`,
        ),
      },
    });
    const skipBuild = command !== 'void deploy';
    if (skipBuild) {
      await execFileAsync('vp', ['build'], { cwd: fixture.root, stdio: 'pipe', timeout: 60_000 });
    }
    deployed = await startDeployedApp(fixture.root, { skipBuild });
  }, 180_000);
  afterAll(async () => {
    await deployed?.stop();
    await fixture?.cleanup();
  });

  it(`is returned only if middleware allows it (${command})`, async () => {
    const refused = await deployed.ask(EARLIER_SCRIPT);
    expect(refused.status).toBe(signedOut);
    expect((await refused.text()) === 'earlier script').toBe(signedOut === 200);
    const found = await deployed.ask(EARLIER_SCRIPT, { headers: { 'X-Signed-In': 'yes' } });
    // An app from `vp build` doesn't tell dispatch which files are missing.
    expect([found.status, await found.text()]).toEqual(
      command === 'void deploy' ? [200, 'earlier script'] : [404, 'Not Found'],
    );
  });
});

describe.each(stableNames)('stable URLs of fingerprinted files in %s', (_kind, app) => {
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

  it('are checked on every visit, unless they have the fingerprint or a header rule', async () => {
    const scripts = await readdir(join(fixture.root, 'dist/client/assets'));
    await checkStableNames(scripts, deployed);
  });
});

describe.each(buildFolders)('the folder of the build on a platform: %s', (_name, table) => {
  let fixture: IsolatedPlayground;
  let deployed: DeployedApp;

  beforeAll(async () => {
    fixture = await writeFileRoutingApp('cloudflare', table.app);
    deployed = await startDeployedApp(fixture.root);
  }, 180_000);
  afterAll(async () => {
    await deployed?.stop();
    await fixture?.cleanup();
  });

  it('runs the check of a route in the folder, and gives missing files no page', async () => {
    const files = Object.keys(deployed.sent.assetManifest).map((path) => path.slice(1));
    await checkBuildFolder(table, files, deployed);
  });
});

it('keeps the 404 that a route in the folder of the build returns for an earlier script', async () => {
  const fixture = await writeFileRoutingApp('cloudflare', {
    files: {
      'pages/index.tsx': page('home'),
      'routes/assets/[name].ts': `import { defineHandler } from 'void';
export const GET = defineHandler((c) => {
  c.status(404);
  return { missing: c.req.param('name') };
});
`,
    },
    routing: {},
  });
  let deployed: DeployedApp | undefined;
  try {
    deployed = await startDeployedApp(fixture.root);
    const response = await deployed.ask(EARLIER_SCRIPT);
    expect([response.status, await response.json()]).toEqual([
      404,
      { missing: EARLIER_SCRIPT.slice('/assets/'.length) },
    ]);
  } finally {
    await deployed?.stop();
    await fixture.cleanup();
  }
}, 180_000);

/** What an SPA's fallbacks do on a platform without `filesFirst`, which has no other way to send the shell. */
describe.each(fallbacks.filter(([kind]) => kind.startsWith('a single-page app')))(
  'fallbacks in %s on an older platform',
  (kind, { app }) => {
    let fixture: IsolatedPlayground;
    let deployed: DeployedApp;

    beforeAll(async () => {
      fixture = await writeFileRoutingApp('cloudflare', app);
      deployed = await startDeployedApp(fixture.root, { isOlderPlatform: true });
    }, 180_000);
    afterAll(async () => {
      await deployed?.stop();
      await fixture?.cleanup();
    });

    it.each([
      ['/deep/link', 'shell'],
      ['/latest.js', 'file demo'],
      ['/docs/none', 'file guide'],
    ])('sends %s', async (path, body) => {
      const response = await deployed.ask(path);
      expect([response.status, await response.text()]).toEqual([
        200,
        expect.stringContaining(body),
      ]);
    });
  },
);
