import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compatibilityTestFiles, compatibilityShard } from './schema-compat-tests.ts';

void test('runs each compatibility file exactly once across isolated runners', () => {
  const files = compatibilityTestFiles(process.cwd());
  for (const count of [3, 6]) {
    const shards = Array.from({ length: count }, (_, i) =>
      compatibilityShard(files, i + 1 + '/' + count),
    );
    assert.deepEqual(shards.flat().sort(), files);
    assert(shards.every((shard) => Math.abs(shard.length - files.length / count) < 1));
  }
  for (const invalid of ['0/3', '2/1', '2', '', '1/0']) {
    assert.throws(() => compatibilityShard(files, invalid));
  }
});
