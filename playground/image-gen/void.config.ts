import { defineConfig } from 'void/config';

export default defineConfig({
  // Prerenders pages at build time, such as /prerendered. Dynamic example pages
  // and image routes still run in the Worker.
  output: 'static',
  cloudflare: { browser: { binding: 'BROWSER' } },
  head: {
    title: 'ImageResponse Playground',
    htmlAttrs: { lang: 'en' },
    meta: [{ name: 'viewport', content: 'width=device-width, initial-scale=1' }],
  },
});
