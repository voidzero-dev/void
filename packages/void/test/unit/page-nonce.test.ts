import { expect, it } from 'vite-plus/test';
import { pageNonce, setPageNonce } from '../../src/pages/page-nonce.ts';
import { openRequest } from '../../src/runtime/request-scope.ts';

it('reads no nonce outside a request', () => {
  expect(pageNonce()).toBeUndefined();
});

it('keeps one nonce per request', async () => {
  await openRequest(async () => {
    expect(pageNonce()).toBeUndefined();
    setPageNonce('bm9uY2UtYQ==');
    await Promise.resolve();
    expect(pageNonce()).toBe('bm9uY2UtYQ==');
  }, true);
  await openRequest(async () => {
    expect(pageNonce()).toBeUndefined();
  }, true);
});

it('reads the nonce from another copy of the module', async () => {
  // An adapter's copy of `void/pages-client` can be a separate instance from the runtime's.
  const secondCopy = '../../src/pages/page-nonce.ts?second-copy';
  const copy = (await import(
    /* @vite-ignore */ secondCopy
  )) as typeof import('../../src/pages/page-nonce.ts');
  expect(copy.pageNonce).not.toBe(pageNonce);
  await openRequest(async () => {
    setPageNonce('bm9uY2UtYg==');
    expect(copy.pageNonce()).toBe('bm9uY2UtYg==');
  }, true);
});
