import { expect, it } from 'vite-plus/test';
import { securityBatchCaps, selectSecurityFocus } from '../../src/security/input/backlog.ts';

const KIB = 1024;
const paths = (prefix: string, count: number) =>
  Array.from({ length: count }, (_, index) => `${prefix}${index}.ts`);

it('drains at most one batch of backlog; new changes keep the focus caps', () => {
  const backlog = paths('src/old', 60);
  const diff = [...paths('src/new', 3), 'src/old59.ts'].map((path) => ({ path, bytes: 100 }));
  const available = new Map([...backlog, ...diff.map((file) => file.path)].map((p) => [p, 100]));
  const drained = selectSecurityFocus({
    backlog,
    diff,
    available,
    maxBacklogFiles: 25,
    maxBacklogBytes: 320 * KIB,
  });
  expect(drained.focus).toEqual([...backlog.slice(0, 25), ...paths('src/new', 3)]);
  // A capped backlog path that also changed waits in the backlog, in its place.
  expect(drained.backlog).toEqual(backlog.slice(25));
  expect(drained.fromBacklog).toBe(25);

  // Without the drain caps the output is as before.
  const all = selectSecurityFocus({ backlog, diff, available });
  expect(all.focus).toEqual([...backlog, ...paths('src/new', 3)]);
  expect(all.backlog).toEqual([]);
});

it('takes the first file over the byte cap, so a batch is never empty', () => {
  const available = new Map([
    ['src/big.ts', 200 * KIB],
    ['src/small.ts', 10],
  ]);
  const diff = [...available].map(([path, bytes]) => ({ path, bytes }));
  expect(
    selectSecurityFocus({ backlog: [], diff, available, maxFiles: 3, maxBytes: 40 * KIB }),
  ).toEqual({ focus: ['src/big.ts'], backlog: ['src/small.ts'], fromBacklog: 0 });
  expect(
    selectSecurityFocus({
      backlog: ['src/big.ts', 'src/small.ts'],
      diff: [],
      available,
      maxBacklogFiles: 3,
      maxBacklogBytes: 40 * KIB,
    }),
  ).toEqual({ focus: ['src/big.ts'], backlog: ['src/small.ts'], fromBacklog: 1 });
});

it('halves the batch per miss, three misses at most', () => {
  expect([0, 1, 2, 3, 4, 5].map(securityBatchCaps)).toEqual(
    [25, 12, 6, 3, 3, 3].map((maxFiles, index) => ({
      maxFiles,
      maxBytes: (320 * KIB) >> Math.min(index, 3),
    })),
  );
});
