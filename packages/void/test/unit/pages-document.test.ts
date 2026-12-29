import { describe, expect, it } from 'vite-plus/test';
import { renderPageDocument } from '../../src/pages/document.ts';

describe('renderPageDocument', () => {
  it('puts the recovery script before the stylesheets, which would delay it', () => {
    const html = renderPageDocument({
      page: { documentOnly: true },
      assetTags: { recovery: '<script></script>', css: '<link>', preloads: '', body: '' },
      appHtml: '',
    });
    expect(html).toContain('<script></script><link>');
  });
});
