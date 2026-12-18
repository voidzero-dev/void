import { Hono } from 'hono';
import { describe, expect, it } from 'vite-plus/test';
import { pathExists } from '../../../../../test/path-exists.ts';
import { renderOperationError } from '../../src/admin/operation-error.tsx';
import type { ApiEnv } from '../../src/env.ts';
import { OperatorError } from '../../src/operator/common.ts';

function adminApp() {
  return new Hono<ApiEnv>().onError(renderOperationError).get('/admin/page', () => {
    throw new OperatorError(409, 'Conflict.');
  });
}

describe('admin favicon', () => {
  it('links the favicon published by the admin client build', async () => {
    const html = await (await adminApp().request('/admin/page')).text();
    expect(html).toContain('<link rel="icon" type="image/svg+xml" href="/admin/favicon.svg">');
    // build-admin-client.mjs publishes src/admin/public under /admin/.
    expect(await pathExists(new URL('../../src/admin/public/favicon.svg', import.meta.url))).toBe(
      true,
    );
  });

  it('keeps the favicon in client navigation payloads', async () => {
    const response = await adminApp().request('/admin/page', {
      headers: { 'X-VoidPages': 'true' },
    });
    const page = await response.json<{ head: { link?: Array<Record<string, string>> } }>();
    expect(page.head.link).toEqual([
      { rel: 'icon', type: 'image/svg+xml', href: '/admin/favicon.svg' },
    ]);
  });
});
