// @vitest-environment happy-dom

import { expect, it, vi } from 'vite-plus/test';
import { createApp, defineComponent, h, KeepAlive, nextTick, ref } from 'vue';

const events: Array<string> = [];
vi.mock('void/pages-client', () => {
  let order = 0;
  return {
    clientHeadOrder: () => order++,
    addClientHead: (head: { title?: string }, at: number) => {
      events.push(`add ${head.title} @${at}`);
      return {
        update: (next: { title?: string }) => events.push(`update ${next.title}`),
        dispose: () => events.push(`dispose ${head.title}`),
      };
    },
  };
});

const { useHead } = await import('../../src/runtime/use-head.ts');

it('removes a kept-alive head while deactivated and restores it in the same order', async () => {
  const title = ref('One');
  const Profile = defineComponent({
    setup() {
      useHead(() => ({ title: title.value }));
      return () => h('p', 'profile');
    },
  });
  const shown = ref(true);
  const app = createApp({
    render: () => h(KeepAlive, null, () => (shown.value ? h(Profile) : h('p', 'other'))),
  });
  app.mount(document.createElement('div'));
  expect(events).toEqual(['add One @0']);

  shown.value = false;
  await nextTick();
  expect(events).toEqual(['add One @0', 'dispose One']);

  title.value = 'Two';
  shown.value = true;
  await nextTick();
  expect(events.slice(2)).toEqual(['add Two @0']);

  app.unmount();
  expect(events.at(-1)).toBe('dispose Two');
});
