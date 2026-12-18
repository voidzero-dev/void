import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { toSlash } from 'pathslash';
import { describe, expect, it, afterEach } from 'vite-plus/test';
import { getSsrServerEntryPath, hasSsrEntry, validateSsrEntry } from '../../src/ssr/entry.ts';

const tempDirs: Array<string> = [];

async function createTempRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'void-ssr-entry-'));
  tempDirs.push(root);
  await mkdir(join(root, 'src'), { recursive: true });
  return root;
}

describe('ssr entry helpers', () => {
  it.each([
    'const handler = () => new Response("ok"); export { handler as "render" };',
    'export { handler as "render" } from "./renderer";',
    'const handler = () => new Response("ok"); export { handler as "default" };',
    'export { handler as "default" } from "./renderer";',
    'export const { render } = { render: () => new Response("ok") };',
    'export const { nested: [, { handler: render }] } = handlers;',
    'export const [render = fallback] = handlers;',
    'const render = () => new Response("ok"); export default render;',
    'function render() { return new Response("ok"); } export default render;',
    'const render = () => new Response("ok"); const alias = render; export default alias;',
    'const { render } = handlers; export default render;',
    'import render from "./renderer"; export default render;',
    'import { render } from "./renderer"; export default render;',
    'import { defineRender as define } from "void"; const render = define(() => new Response("ok")); export default render;',
    'const render = (() => new Response("ok")) satisfies Function; export default render;',
  ])('accepts renderer bindings: %s', async (source) => {
    const root = await createTempRoot();
    await writeFile(join(root, 'src/main.client.ts'), 'console.log("client");');
    await writeFile(join(root, 'src/main.ssr.ts'), source);
    expect(validateSsrEntry(root)).toBe(toSlash(join(root, 'src/main.ssr.ts')));
  });

  it('resolves long renderer alias chains without overflowing the stack', async () => {
    const root = await createTempRoot();
    const aliases = Array.from(
      { length: 10_000 },
      (_, index) => `const alias${index + 1} = alias${index};`,
    ).join('\n');
    await writeFile(join(root, 'src/main.client.ts'), 'console.log("client");');
    await writeFile(
      join(root, 'src/main.ssr.ts'),
      `const alias0 = () => new Response('ok'); ${aliases} export default alias10000;`,
    );
    expect(validateSsrEntry(root)).toBe(toSlash(join(root, 'src/main.ssr.ts')));
  });

  it.each([
    'const render = 42; export default render;',
    'const render = () => new Response("ok"); export { render as "helper" };',
    'export { type render as "render" } from "./renderer";',
    'export { type render as "default" } from "./renderer";',
    'const first = second; const second = first; export default first;',
    'export default missing;',
    'export const { render: helper } = handlers;',
    'export const { helper = render } = handlers;',
    'import type { render } from "./renderer"; export default render;',
  ])('rejects missing or non-callable renderer bindings: %s', async (source) => {
    const root = await createTempRoot();
    await writeFile(join(root, 'src/main.client.ts'), 'console.log("client");');
    await writeFile(join(root, 'src/main.ssr.ts'), source);
    expect(() => validateSsrEntry(root)).toThrow('Export `render(c, assetTags)`');
  });

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('returns null when ssr entry is missing', async () => {
    const root = await createTempRoot();
    expect(hasSsrEntry(root)).toBe(false);
    expect(getSsrServerEntryPath(root)).toBeNull();
    expect(validateSsrEntry(root)).toBeNull();
  });

  it('validates exported render function', async () => {
    const root = await createTempRoot();
    const file = join(root, 'src', 'main.ssr.ts');
    await writeFile(
      join(root, 'src', 'main.client.tsx'),
      "import { hydrateRoot } from 'react-dom/client'; hydrateRoot(document, null);",
    );
    await writeFile(
      file,
      "export async function render(request, env) { return new Response('ok'); }",
    );

    expect(hasSsrEntry(root)).toBe(true);
    expect(validateSsrEntry(root)).toBe(toSlash(file));
  });

  it('supports tsx ssr entry files', async () => {
    const root = await createTempRoot();
    const file = join(root, 'src', 'main.ssr.tsx');
    await writeFile(join(root, 'src', 'main.client.ts'), "console.log('client entry');");
    await writeFile(
      file,
      "export async function render(request, env) { return new Response('<div>ok</div>'); }",
    );

    expect(hasSsrEntry(root)).toBe(true);
    expect(validateSsrEntry(root)).toBe(toSlash(file));
  });

  it('supports default defineRender export', async () => {
    const root = await createTempRoot();
    const file = join(root, 'src', 'main.ssr.ts');
    await writeFile(join(root, 'src', 'main.client.ts'), "console.log('client entry');");
    await writeFile(
      file,
      "import { defineRender } from 'void'; export default defineRender(async () => new Response('ok'));",
    );

    expect(hasSsrEntry(root)).toBe(true);
    expect(validateSsrEntry(root)).toBe(toSlash(file));
  });

  it('throws when both ts and tsx ssr entries exist', async () => {
    const root = await createTempRoot();
    await writeFile(join(root, 'src', 'main.client.ts'), "console.log('client entry');");
    await writeFile(
      join(root, 'src', 'main.ssr.ts'),
      "export async function render(request, env) { return new Response('ok'); }",
    );
    await writeFile(
      join(root, 'src', 'main.ssr.tsx'),
      "export async function render(request, env) { return new Response('ok'); }",
    );

    expect(() => validateSsrEntry(root)).toThrow('Multiple SSR entry files found');
  });

  it('throws for missing render export', async () => {
    const root = await createTempRoot();
    await writeFile(join(root, 'src', 'main.client.ts'), "console.log('client entry');");
    await writeFile(
      join(root, 'src', 'main.ssr.ts'),
      "export const notRender = () => new Response('ok');",
    );

    expect(() => validateSsrEntry(root)).toThrow(
      'Export `render(c, assetTags)` or `export default defineRender(...)`',
    );
  });

  it('does not accept a render export mentioned only in a comment', async () => {
    const root = await createTempRoot();
    await writeFile(join(root, 'src', 'main.client.ts'), "console.log('client entry');");
    await writeFile(
      join(root, 'src', 'main.ssr.ts'),
      '// export const render = () => null;\nexport const other = 1;',
    );
    expect(() => validateSsrEntry(root)).toThrow('Export `render(c, assetTags)`');
  });

  it('does not treat a type-only render export as a valid entry', async () => {
    const root = await createTempRoot();
    await writeFile(join(root, 'src', 'main.client.ts'), "console.log('client entry');");
    await writeFile(
      join(root, 'src', 'main.ssr.ts'),
      `type render = () => Response;
export type { render };`,
    );

    expect(() => validateSsrEntry(root)).toThrow(
      'Export `render(c, assetTags)` or `export default defineRender(...)`',
    );
  });

  it('throws when server entry exists without client entry', async () => {
    const root = await createTempRoot();
    await writeFile(
      join(root, 'src', 'main.ssr.ts'),
      "export async function render(request, env) { return new Response('ok'); }",
    );

    expect(() => validateSsrEntry(root)).toThrow('ssr: Missing client entry');
  });

  it('throws when client entry exists without server entry', async () => {
    const root = await createTempRoot();
    await writeFile(join(root, 'src', 'main.client.ts'), "console.log('client entry');");

    expect(() => validateSsrEntry(root)).toThrow('ssr: Missing server entry');
  });
});
