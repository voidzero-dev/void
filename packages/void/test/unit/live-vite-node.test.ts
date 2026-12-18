import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { toSlash } from 'pathslash';
import { createServer } from 'vite';
import { expect, it, onTestFinished } from 'vite-plus/test';

const liveModule = toSlash(join(import.meta.dirname, '../../src/runtime/live/index.ts'));

// A Vite plugin that loads a server module in Node (SSR re-evaluation, HMR) evaluates the
// stream module again while void/live keeps its state.
it('defines a stream again when Vite evaluates its module again in Node', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'void-live-vite-node-')));
  onTestFinished(async () => await rm(root, { recursive: true, force: true }));
  const streamFile = join(root, 'live.ts');
  await writeFile(
    streamFile,
    `import { defineLiveStream } from ${JSON.stringify(liveModule)};
export const live = defineLiveStream({ id: 'app', allowAnonymousControl: true });
`,
  );
  const server = await createServer({
    root,
    configFile: false,
    logLevel: 'silent',
    server: { middlewareMode: true, hmr: false, watch: null },
    appType: 'custom',
  });
  onTestFinished(() => server.close());

  const first = await server.ssrLoadModule(streamFile);
  const module = server.moduleGraph.getModuleById(toSlash(streamFile));
  expect(module).toBeDefined();
  server.moduleGraph.invalidateModule(module!);
  const second = await server.ssrLoadModule(streamFile);

  expect(second.live).not.toBe(first.live);
  expect(typeof second.live.publish).toBe('function');
});
