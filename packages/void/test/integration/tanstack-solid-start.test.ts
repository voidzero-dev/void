import type { ChildProcess } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import {
  createIsolatedPlayground,
  killChild,
  spawnFixtureServer,
  startServer,
} from '../../../../test/integration-helpers.ts';
import type { IsolatedPlayground } from '../../../../test/integration-helpers.ts';

const ROOT = join(import.meta.dirname, '..', '..', '..', '..');
const PLAYGROUND = 'playground/tanstack-solid-start';
let DEV_BASE: string;

describe('playground/tanstack-solid-start dev', () => {
  let fixture: IsolatedPlayground;
  let child: ChildProcess;

  beforeAll(async () => {
    fixture = await createIsolatedPlayground(ROOT, PLAYGROUND);
    // Another process can answer on the port before this server starts,
    // so only this app's page counts as ready.
    const server = await startServer(
      (port) => {
        child = spawnFixtureServer(fixture.root, 'dev', port);
        return child;
      },
      20_000,
      { expectBody: 'TanStack Solid Start + Void' },
    );
    DEV_BASE = server.base;
  });

  afterAll(async () => {
    if (child) {
      await killChild(child);
    }
    await fixture?.cleanup();
  });

  it('applies env.ts to server routes', async () => {
    const response = await fetch(`${DEV_BASE}/api/env`);
    expect(await response.json()).toEqual({ SCHEMA_DEFAULT: 48_213 });
  });

  it('renders home page with SSR', async () => {
    const response = await fetch(`${DEV_BASE}/`);
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain('TanStack Solid Start + Void');
  });

  it('smoke route exercises D1 and KV', async () => {
    const response = await fetch(`${DEV_BASE}/smoke`);
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain('Alice');
    expect(html).toContain('ok');
  });
});

describe('playground/tanstack-solid-start dev with a leftover React dependency', () => {
  let fixture: IsolatedPlayground;
  let child: ChildProcess;
  let base: string;

  beforeAll(async () => {
    fixture = await createIsolatedPlayground(ROOT, PLAYGROUND);
    // An app moved from React to Solid can keep the React package in package.json. The React
    // server entry cannot render Solid routes, and this fixture does not even install it.
    const packagePath = join(fixture.root, 'package.json');
    const packageJson = JSON.parse(await readFile(packagePath, 'utf8')) as {
      dependencies: Record<string, string>;
    };
    packageJson.dependencies['@tanstack/react-start'] = '*';
    await writeFile(packagePath, `${JSON.stringify(packageJson, null, 2)}\n`);
    const server = await startServer(
      (port) => {
        child = spawnFixtureServer(fixture.root, 'dev', port);
        return child;
      },
      20_000,
      { expectBody: 'TanStack Solid Start + Void' },
    );
    base = server.base;
  });

  afterAll(async () => {
    if (child) {
      await killChild(child);
    }
    await fixture?.cleanup();
  });

  it('renders with the server entry of the loaded Solid plugin', async () => {
    const response = await fetch(`${base}/`);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('TanStack Solid Start + Void');
    expect(
      await readFile(join(fixture.root, '.void/tanstack-start-trigger-wrapper.ts'), 'utf8'),
    ).toContain('import original from "@tanstack/solid-start/server-entry";');
  });
});
