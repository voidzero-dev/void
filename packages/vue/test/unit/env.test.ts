import { expect, it } from 'vite-plus/test';
import { createSSRApp, unref, watch } from 'vue';
import type { Component } from 'vue';
import { renderToString } from 'vue/server-renderer';
// The browser's copy. In a test, `void/env` is the server's.
import { env } from '../../../void/src/runtime/env/public-client.ts';

const render = (component: Component) => renderToString(createSSRApp(component));

// Vitest exposes no `VITE_*` key to this copy, so the templates read `MODE`.
it.each<[string, Component]>([
  ['setup() returns env in an object', { setup: () => ({ env }), template: '{{ env.MODE }}' }],
  ['data() returns env in an object', { data: () => ({ env }), template: '{{ env.MODE }}' }],
  ['setup() returns env', { setup: () => env, template: '{{ MODE }}' }],
  ['data() returns env', { data: () => env, template: '{{ MODE }}' }],
  [
    'a watcher returns env',
    {
      setup() {
        watch(
          () => env,
          () => {},
          { immediate: true },
        );
        return { env };
      },
      template: '{{ env.MODE }}',
    },
  ],
])('renders a client value when %s', async (_case, component) => {
  expect(await render(component)).toBe('test');
});

it.each(['VITE_TYPO', 'APP_SECRET', '__APP_SECRET'])(
  'names %s, which is not exposed to the client',
  (key) => {
    // A template reads an import through `unref()`.
    expect(() => unref(env)[key]).toThrow(`env: Key '${key}' is not exposed to the client`);
  },
);
