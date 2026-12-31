import { mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { toSlash } from 'pathslash';
import { resolveConfig } from 'vite';
import type { PluginOption } from 'vite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { voidPlugin } from '../../src/index.ts';

let workspace: string;
let app: string;

beforeEach(async () => {
  workspace = toSlash(await realpath(await mkdtemp(join(tmpdir(), 'void-project-root-'))));
  app = toSlash(join(workspace, 'apps', 'storefront'));
  await mkdir(join(app, 'routes'), { recursive: true });
  vi.spyOn(process, 'cwd').mockReturnValue(workspace);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(workspace, { recursive: true, force: true });
});

const resolveApp = (root: string | undefined, plugins: Array<PluginOption>) =>
  resolveConfig({ root, plugins, configFile: false, logLevel: 'silent' }, 'serve');

describe('voidPlugin root', () => {
  it('resolves a relative folder against the current one', async () => {
    await resolveApp(app, [voidPlugin({ root: 'apps/storefront' })]);

    expect(await readdir(app)).toContain('.void');
    expect(await readdir(workspace)).toEqual(['apps']);
  });

  it("fails when Vite's root is another folder", async () => {
    await expect(resolveApp(workspace, [voidPlugin({ root: app })])).rejects.toThrow(
      `"root" is ${app}, but Vite's root is ${workspace}. Pass the app's folder to the command`,
    );
  });

  it("sets Vite's root when nothing else does", async () => {
    const config = await resolveApp(undefined, [voidPlugin({ root: app })]);
    expect(config.root).toBe(app);
  });

  it("fails when Vite's root is a folder of the app", async () => {
    const inner = `${app}/client`;
    await mkdir(inner);
    await expect(resolveApp(inner, [voidPlugin({ root: app })])).rejects.toThrow(
      `"root" is ${app}, but Vite's root is ${inner}.`,
    );
  });

  // Nuxt starts Vite in its `srcDir`.
  it("accepts a folder of the app as Vite's root when a framework sets it", async () => {
    const inner = `${app}/app`;
    await mkdir(inner);
    await writeFile(join(app, 'package.json'), '{"dependencies":{"nuxt":"*"}}');
    const config = await resolveApp(inner, [voidPlugin({ root: app })]);
    expect(config.root).toBe(inner);
    await expect(resolveApp(workspace, [voidPlugin({ root: app })])).rejects.toThrow(
      `but Vite's root is ${workspace}`,
    );
  });

  it("leaves Vite's root alone without the option", async () => {
    vi.mocked(process.cwd).mockReturnValue(app);
    const inner = `${app}/client`;
    await mkdir(inner);
    const config = await resolveApp(inner, [voidPlugin()]);
    expect(config.root).toBe(inner);
  });

  it("accepts a link to Vite's root", async () => {
    const link = toSlash(join(workspace, 'link'));
    await symlink(app, link, 'junction');
    await expect(resolveApp(link, [voidPlugin({ root: app })])).resolves.toBeDefined();
  });

  it('fails for a folder that does not exist, and does not create it', async () => {
    expect(() => voidPlugin({ root: 'apps/typo' })).toThrow('ENOENT');
    expect(await readdir(join(workspace, 'apps'))).toEqual(['storefront']);
  });

  it('reaches an adapter in a nested or promised list of plugins', async () => {
    const roots: Array<string> = [];
    const adapter = {
      name: 'adapter',
      api: { voidProjectRoot: (root: string) => roots.push(root) },
    };
    await resolveApp(app, [[Promise.resolve([adapter]), false], voidPlugin({ root: app })]);
    expect(roots).toEqual([app]);

    roots.length = 0;
    await resolveApp(app, [adapter, voidPlugin()]);
    expect(roots).toEqual([]);
  });
});
