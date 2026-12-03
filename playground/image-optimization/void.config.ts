import { defineConfig } from 'void/config';
import { remoteImage } from './src/photos.ts';

export default defineConfig({
  // Browser Run Quick Actions, which draw the generated images, need this date or later.
  worker: { compatibility_date: '2026-03-24' },
  head: {
    title: 'Image Optimization Playground',
    htmlAttrs: { lang: 'en' },
    meta: [{ name: 'viewport', content: 'width=device-width, initial-scale=1' }],
  },
  images: {
    remotePatterns: [new URL(remoteImage)],
    qualities: [40, 75, 90],
    formats: ['image/avif', 'image/webp'],
  },
});
