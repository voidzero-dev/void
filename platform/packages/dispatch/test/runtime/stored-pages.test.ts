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
    expect([first, second].map(({ headers }) => headers.get('X-Rule'))).toEqual(['page', 'page']);
  });

  it('says at the deploy that middleware runs for stored pages', () => {
    const output = stripVTControlCharacters(deployed.sent.output).replaceAll(/\s+/g, ' ');
    expect(output).toContain(
      'also run for 18 stored pages and 4 stored routes, and each one starts the app.',
    );
  });

  it('warns when the platform is too old to run middleware for stored pages', async () => {
    const { output } = await deployToFakePlatform(fixture.root, {
      filesFirst: false,
      skipBuild: true,
    });
    const text = stripVTControlCharacters(output).replaceAll(/[\s│]+/g, ' ');
    // The ones that middleware/ covers, and three pages and four routes with a check of their own.
    expect(text).toContain(
      'sends 21 stored pages and 8 stored routes without running middleware, checks included.',
    );
    expect(text).not.toContain('each one starts the app');
  }, 60_000);

  it.each([
    // A path that the page's pattern matches, and none that a sample of the pattern has.
    [['/catalog/blue'], '1 stored page and 1 public file'],
    [['/catalog/:item/', '/other'], undefined],
    [['/catalog/**', '!/catalog/blue'], '1 stored page'],
    [['/catalog/**', '!/catalog/**'], undefined],
    [['/:section/blue'], '1 stored page, 1 stored route and 1 public file'],
    [['/catalog/blue/:more'], undefined],
    [['/stamp/7'], '1 stored route'],
    // It only takes a POST.
    [['/order/7'], undefined],
  ])(
    'warns about a page or route that middleware on %j covers in part',
    async (paths, skipped) => {
      const app = await writeFileRoutingApp('cloudflare', {
        files: {
          'middleware/01.check.ts': `export const paths = ${JSON.stringify(paths)};
export default (c, next) => (c.req.header('X-Name') ? next() : c.text('sign in', 401));
`,
          'pages/index.tsx': 'export default () => <main>home</main>;\n',
          'pages/catalog/[item].tsx': 'export default () => <main>item</main>;\n',
          'pages/catalog/[item].server.ts':
            'export const revalidate = 60;\nexport const loader = () => ({});\n',
          // Its URL is one of the page's.
          'public/catalog/blue.html': 'file blue',
          'routes/stamp/[id].ts': 'export const GET = (c) => c.text("stamp");\n',
          'routes/order/[id].ts': 'export const POST = (c) => c.text("order");\n',
        },
        routing: { revalidate: { '/stamp/*': 60, '/order/*': 60 } },
      });
      try {
        const { output } = await deployToFakePlatform(app.root, { filesFirst: false });
        const text = stripVTControlCharacters(output).replaceAll(/[\s│]+/g, ' ');
        const found = /platform sends (.+?) without running middleware/.exec(text)?.[1];
        expect(found, text).toBe(skipped);
      } finally {
        await app.cleanup();
      }
    },
    90_000,
  );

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
    const text = stripVTControlCharacters(older.output).replaceAll(/[\s│]+/g, ' ');
    expect(text).toMatch(
      /An older Void made this build, so the platform sends \d+ stored pages and \d+ stored routes without running middleware/,
    );
    expect(text).toContain('Run `void deploy` without `--skip-build`.');
    expect(again.output).not.toContain('An older Void');
  }, 60_000);

  it.each([
    ['no middleware', undefined, undefined],
    ['middleware in a page', 'pages/item/[id].server.ts', '1 stored page'],
    ['middleware in a route', 'routes/stamp/[id].ts', '1 stored route'],
    ['a _middleware file', 'routes/stamp/_middleware.ts', '1 stored route'],
  ])(
    'warns about an older build of an app with %s',
    async (_, file, skipped) => {
      const pass = '(c, next) => next()';
      const app = await writeFileRoutingApp('cloudflare', {
        files: {
          'pages/index.tsx': 'export default () => <main>home</main>;\n',
          'pages/item/[id].tsx': 'export default () => <main>item</main>;\n',
          'routes/stamp/[id].ts': 'export const GET = (c) => c.text("stamp");\n',
          ...(file && {
            [file]: {
              'pages/item/[id].server.ts': `import { defineHandler } from 'void';
export const loader = defineHandler(${pass}, () => ({}));
`,
              'routes/stamp/[id].ts': `import { defineHandler } from 'void';
export const GET = defineHandler(${pass}, (c) => c.text('stamp'));
`,
              'routes/stamp/_middleware.ts': `export default ${pass};\n`,
            }[file],
          }),
        },
        routing: { revalidate: { '/item/*': 60, '/stamp/*': 60 } },
      });
      try {
        await deployToFakePlatform(app.root, { filesFirst: true });
        await rm(join(app.root, 'dist/ssr.middleware.json'));
        const { output } = await deployToFakePlatform(app.root, {
          filesFirst: true,
          skipBuild: true,
        });
        const text = stripVTControlCharacters(output).replaceAll(/[\s│]+/g, ' ');
        const found = /older Void made this build, so the platform sends (.+?) without/.exec(text);
        expect(found?.[1], text).toBe(skipped);
      } finally {
        await app.cleanup();
      }
    },
    90_000,
  );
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

  checkNoncePages(() => deployed);
});
