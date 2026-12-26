import { expect, it } from 'vite-plus/test';
import { resolveDeployFiles } from '../../src/index.ts';

it('reads each header rule once, however many files there are', () => {
  let reads = 0;
  const rules = Array.from({ length: 300 }, (_, index) => ({
    get pattern() {
      reads++;
      return `/ruled/${index}.txt`;
    },
    headers: [['X-Rule', String(index)]] as Array<[string, string]>,
  }));
  const files = Array.from({ length: 300 }, (_, index) => ({
    path: `/ruled/${index}.txt`,
    fingerprinted: false,
  }));
  const list = resolveDeployFiles(files, rules);
  expect(list.policies[list.files['/ruled/299.txt']]).toContainEqual(['x-rule', '299']);
  expect(reads).toBe(300);
});
