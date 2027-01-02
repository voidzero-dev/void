/** The tables of `url-forms.ts` against real builds. The platform's tests run them too. */
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { spawn } from 'cross-spawn';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { execFileAsync, spawnAsync } from '../../../../test/child-process.ts';
import { killChild, spawnTestServer, startServer } from '../../../../test/integration-helpers.ts';
import type { IsolatedPlayground } from '../../../../test/integration-helpers.ts';
import { checkFileRouting, writeFileRoutingApp } from '../helpers/file-routing.ts';
import {
  addedFiles,
  besidePages,
  conflictsIn,
  htmlModes,
  leftOutUrls,
  namedUrls,
} from '../helpers/url-forms.ts';

describe.each([
  ['node', 'auto-trailing-slash'] as const,
  ...htmlModes.map((mode) => ['cloudflare', mode] as const),
])('every URL of a file on %s with %s', (target, mode) => {
  describe.each([
    ['that middleware and rules name', namedUrls],
    ['that middleware leaves out', leftOutUrls],
  ] as const)('%s', (_name, table) => {
    let fixture: IsolatedPlayground;
    const children: Array<ReturnType<typeof spawn>> = [];
    const servers = new Map<'dev' | 'production', string>();

    beforeAll(async () => {
      fixture = await writeFileRoutingApp(target, table.app(mode));
      const env = { ...process.env, VOID_INSPECTOR_PORT: 'false' };
      await execFileAsync('vp', ['build'], { cwd: fixture.root, stdio: 'pipe', timeout: 60_000 });
      for (const server of ['dev', 'production'] as const) {
        const { base } = await startServer((port) => {
          const isNode = target === 'node' && server === 'production';
          const flags = ['--host', '127.0.0.1', '--port', String(port), '--strictPort'];
          const child = isNode
            ? spawnTestServer(process.execPath, ['dist/ssr/index.js'], {
                cwd: fixture.root,
                env: { ...env, PORT: String(port) },
              })
            : spawnTestServer('vp', [server === 'dev' ? 'dev' : 'preview', ...flags], {
                cwd: fixture.root,
                env,
              });
          children.push(child);
          return child;
        }, 30_000);
        await (await fetch(base)).text();
        servers.set(server, base);
      }
    }, 120_000);
    afterAll(async () => {
      await Promise.all(children.map(async (child) => killChild(child)));
      await fixture?.cleanup();
    });

    describe.each(['production', 'dev'] as const)('in %s', (server) => {
      checkFileRouting(
        table.cases(mode),
        () => {
          const origin = servers.get(server)!;
          return { origin, ask: async (path, init) => fetch(origin + path, init) };
        },
        server,
      );
    });
  });
});

/** A platform ignores `cloudflare.assets`, so a build that `void deploy` starts does too. */
describe.each([
  ...htmlModes.map((mode) => ['vp build', mode, conflictsIn(mode)] as const),
  ...htmlModes.map((mode) => ['void deploy', mode, conflictsIn('auto-trailing-slash')] as const),
])('files beside pages in %s with %s', (command, mode, conflicts) => {
  it(`stops for ${conflicts.join(', ')}`, async () => {
    const fixture = await writeFileRoutingApp('cloudflare', {
      ...besidePages,
      cloudflare: { assets: { html_handling: mode } },
    });
    try {
      const build = await spawnAsync('vp', ['build'], {
        cwd: fixture.root,
        encoding: 'utf8',
        timeout: 60_000,
        env: {
          ...process.env,
          // What `void deploy` sets for a platform.
          ...(command === 'void deploy' && { VOID_DEPLOY_PROJECT_ID: 'proj_test' }),
        },
      });
      const output = build.stdout + build.stderr;
      expect(build.status, output).not.toBe(0);
      const found = [...output.matchAll(/^(?:.*\s)?(\/\S*) has two answers:/gm)].map(
        (match) => match[1],
      );
      expect([...new Set(found)].sort()).toEqual(conflicts);
    } finally {
      await fixture.cleanup();
    }
  }, 90_000);
});

describe('files that are added to the output before a Node.js server starts', () => {
  let fixture: IsolatedPlayground;
  let child: ReturnType<typeof spawn> | undefined;
  let origin = '';
  beforeAll(async () => {
    fixture = await writeFileRoutingApp('node', addedFiles.app);
    await execFileAsync('vp', ['build'], { cwd: fixture.root, stdio: 'pipe', timeout: 60_000 });
    for (const [file, content] of Object.entries(addedFiles.added)) {
      await writeFile(join(fixture.root, 'dist/client', file), content);
    }
    const server = await startServer((port) => {
      child = spawnTestServer(process.execPath, ['dist/ssr/index.js'], {
        cwd: fixture.root,
        env: { ...process.env, PORT: String(port) },
      });
      return child;
    }, 30_000);
    origin = server.base;
  }, 120_000);
  afterAll(async () => {
    if (child) {
      await killChild(child);
    }
    await fixture?.cleanup();
  });

  checkFileRouting(
    addedFiles.cases,
    () => ({ origin, ask: async (path, init) => fetch(origin + path, init) }),
    'production',
  );
});
