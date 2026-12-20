import { Hono } from 'hono';
import { describe, expect, it } from 'vite-plus/test';
import { replaceContextMethod } from '../../src/pages/context-method.ts';

// Hono 5 defines the context's methods as getters without setters, so assigning one throws.
describe('replaceContextMethod', () => {
  it('replaces a method for the request, and each restore puts back what was there', async () => {
    const seen: Array<string> = [];
    let before: PropertyDescriptor | undefined;
    let after: PropertyDescriptor | undefined;
    const app = new Hono();
    app.notFound((c) => c.text('app', 404));
    app.get('/', async (c) => {
      before = Object.getOwnPropertyDescriptor(c, 'notFound');
      const restoreOuter = replaceContextMethod(c, 'notFound', () => c.text('outer', 404));
      const restoreInner = replaceContextMethod(c, 'notFound', () => c.text('inner', 404));
      seen.push(await (await c.notFound()).text());
      restoreInner();
      seen.push(await (await c.notFound()).text());
      restoreOuter();
      seen.push(await (await c.notFound()).text());
      after = Object.getOwnPropertyDescriptor(c, 'notFound');
      return c.body(null, 204);
    });

    expect((await app.request('/')).status).toBe(204);
    expect(seen).toEqual(['inner', 'outer', 'app']);
    expect(after).toEqual(before);
  });

  it("is the method that Hono's own methods call", async () => {
    const names: Array<string> = [];
    const app = new Hono();
    app.get('/', (c) => {
      const header = c.header.bind(c);
      replaceContextMethod(c, 'header', (...args) => {
        names.push(args[0]);
        header(...args);
      });
      return c.redirect('/next');
    });

    const response = await app.request('/');
    expect(response.headers.get('Location')).toBe('/next');
    expect(names).toEqual(['Location']);
  });
});
