import { defineConfig } from 'void/config';

export default defineConfig({
  // Default `output: 'server'`: pages stay server-rendered on request, while any
  // `routes/` file with `export const prerender = true` is still built into
  // static assets at `vp build` time.
  output: 'server',
  worker: { compatibility_date: '2026-03-24' },
  head: {
    title: 'Route Prerendering Playground',
    htmlAttrs: { lang: 'en' },
    meta: [{ name: 'viewport', content: 'width=device-width, initial-scale=1' }],
    link: [{ rel: 'icon', type: 'image/png', href: '/favicon.png' }],
  },
});
