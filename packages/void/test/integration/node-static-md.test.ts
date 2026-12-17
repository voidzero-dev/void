import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { execFileAsync } from '../../../../test/child-process.ts';
import { createIsolatedPlayground } from '../../../../test/integration-helpers.ts';
import type { IsolatedPlayground } from '../../../../test/integration-helpers.ts';
import { pathExists } from '../../../../test/path-exists.ts';

// A Markdown-only pages app still needs a client build: its closeBundle
// prerenders. Markdown pages are implicit islands, so the client input comes
// from the islands plugin; without it the build fails with UNRESOLVED_ENTRY.
const ROOT = join(import.meta.dirname, '..', '..', '..', '..');
const PLAYGROUND = 'playground/node-static-md';
let fixture: IsolatedPlayground;
let DIST: string;

describe('playground/node-static-md build (Markdown-only, target: node, output: static)', () => {
  beforeAll(async () => {
    fixture = await createIsolatedPlayground(ROOT, PLAYGROUND);
    DIST = join(fixture.root, 'dist');
    await execFileAsync('vp', ['run', 'build'], { cwd: fixture.root, stdio: 'pipe' });
  });

  afterAll(async () => {
    await fixture?.cleanup();
  });

  it('emits the Node SSR entry', async () => {
    expect(await pathExists(join(DIST, 'ssr/app.js'))).toBe(true);
  });

  it('prerenders Markdown pages to HTML', async () => {
    const index = join(DIST, 'client/index.html');
    const post = join(DIST, 'client/posts/hello.html');
    expect(await pathExists(index)).toBe(true);
    expect(await pathExists(post)).toBe(true);

    const postHtml = await readFile(post, 'utf8');
    expect(postHtml).toContain('<!doctype html>');
    // The Markdown body and its syntax-highlighted code block were rendered.
    expect(postHtml).toContain('Hello');
    expect(postHtml).toContain('shiki');
  });

  it('keeps prerendered Markdown pages free of client JS bundles', async () => {
    const postHtml = await readFile(join(DIST, 'client/posts/hello.html'), 'utf8');
    // No framework hydration/entry bundle is referenced by a zero-JS page.
    expect(postHtml).not.toContain('type="module"');
    expect(postHtml).not.toContain('src="/assets/');
  });
});
