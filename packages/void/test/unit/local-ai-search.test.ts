import { expect, it } from 'vite-plus/test';
import { bindLocalAiSearch } from '../../src/local-ai-search.ts';

type WorkerEnv = Parameters<typeof bindLocalAiSearch>[0];

it('serves a namespace locally unless the binding asks for the deployed one', () => {
  const env: WorkerEnv = {
    SEARCH: { type: 'ai-search-namespace', namespace: 'chat' },
    DEPLOYED: { type: 'ai-search-namespace', namespace: 'chat', dev: { remote: true } },
    KV: { type: 'kv', id: 'local' },
  };
  const { DEPLOYED, KV } = env;

  expect(bindLocalAiSearch(env)).toBe(true);

  expect(env).toEqual({
    SEARCH: {
      type: 'worker',
      worker: 'void-local-ai-search',
      exportName: 'LocalAiSearch',
      props: { namespace: 'chat' },
    },
    DEPLOYED,
    KV,
  });
});

it('adds no Worker for an app that only uses deployed namespaces, or none', () => {
  expect(bindLocalAiSearch({})).toBe(false);
  expect(
    bindLocalAiSearch({
      SEARCH: { type: 'ai-search-namespace', namespace: 'chat', dev: { remote: true } },
    }),
  ).toBe(false);
});
