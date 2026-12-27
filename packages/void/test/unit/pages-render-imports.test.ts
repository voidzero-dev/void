import { expect, it } from 'vite-plus/test';
import {
  createLazyImports,
  loadLazyComponent,
  recordLazyRendered,
  recordPageRenderModules,
  recordRenderImport,
} from '../../src/pages/render-imports.ts';
import { openRequest } from '../../src/runtime/request-scope.ts';

it('leaves out a lazy component that a render loads and never renders', async () => {
  const preloaded = createLazyImports();
  const modules = await openRequest(async () => {
    const read = recordPageRenderModules();
    await loadLazyComponent(preloaded, () =>
      recordRenderImport('src/Preloaded.tsx', Promise.resolve()),
    );
    return await read();
  }, false);
  expect(modules).toEqual([]);
  expect([...preloaded.modules.keys()]).toEqual(['src/Preloaded.tsx']);
});

it("keeps what a factory's second run imports after the first run fails", async () => {
  const component = createLazyImports();
  const render = async (module: string, loaded: Promise<unknown>) =>
    await openRequest(async () => {
      const read = recordPageRenderModules();
      recordLazyRendered(component);
      await loadLazyComponent(component, () => recordRenderImport(module, loaded)).catch(() => {});
      return await read();
    }, false);
  expect(await render('src/Broken.tsx', Promise.reject(new Error('broken module')))).toEqual([]);
  expect(await render('src/Chart.tsx', Promise.resolve())).toEqual(['src/Chart.tsx']);
});
