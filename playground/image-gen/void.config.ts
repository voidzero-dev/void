import { defineConfig } from 'void/config';

export default defineConfig({
  cloudflare: { browser: { binding: 'BROWSER' } },
  head: {
    title: 'ImageResponse Playground',
    htmlAttrs: { lang: 'en' },
    meta: [{ name: 'viewport', content: 'width=device-width, initial-scale=1' }],
  },
});
