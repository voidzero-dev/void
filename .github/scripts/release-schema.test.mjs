import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compatibilityTestFiles, compatibilityShard } from './schema-compat-tests.ts';

void test('runs each compatibility file exactly once across isolated runners', () => {
  const files = compatibilityTestFiles(process.cwd());
  const shards = [1, 2, 3].map((i) => compatibilityShard(files, i + '/3'));
  assert.deepEqual(shards.flat().sort(), files);
  assert(shards.every((shard) => Math.abs(shard.length - files.length / 3) < 1));
  for (const invalid of ['0/3', '2/1', '2', '', '1/0']) {
    assert.throws(() => compatibilityShard(files, invalid));
  }
});
