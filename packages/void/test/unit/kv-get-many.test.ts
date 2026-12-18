import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { kv } from '../../src/runtime/kv/index.ts';
import { createTestEnv } from '../../src/testing/index.ts';
import type { TestEnv } from '../../src/testing/index.ts';

type Author = { name: string; posts: number };

let root: string;
let t: TestEnv;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'void-kv-get-many-'));
  await writeFile(join(root, 'package.json'), '{ "name": "fixture", "type": "module" }');
  await writeFile(
    join(root, 'void.config.ts'),
    'export default { inference: { bindings: { kv: true } } };\n',
  );
  t = await createTestEnv({ root });
});

afterAll(async () => {
  await t.dispose();
  await rm(root, { recursive: true, force: true });
});

describe('kv.get(keys) against Miniflare KV', () => {
  it('reads JSON values for many keys and maps missing keys to null', async () => {
    const values = await t.run(async () => {
      await kv.put('count', 12);
      await kv.put('quoted', '123');
      await kv.put('author', { name: 'Alice', posts: 3 });
      await (t.env.KV as KVNamespace).put('raw', 'plain text');
      return kv.get<unknown>(['count', 'quoted', 'author', 'raw', 'missing']);
    });

    expect(values).toEqual(
      new Map<string, unknown>([
        ['count', 12],
        ['quoted', '123'],
        ['author', { name: 'Alice', posts: 3 }],
        ['raw', 'plain text'],
        ['missing', null],
      ]),
    );
  });

  it('reads a typed map by its own keys', async () => {
    const values = await t.run(async () => {
      const authors = kv.map<Author>('authors');
      await authors.put('alice', { name: 'Alice', posts: 3 });
      await authors.put('bob', { name: 'Bob', posts: 1 });
      await kv.put('alice', { name: 'Not in the map', posts: 0 });
      return authors.get(['alice', 'bob', 'carol', 'alice']);
    });

    expect(values).toEqual(
      new Map<string, Author | null>([
        ['alice', { name: 'Alice', posts: 3 }],
        ['bob', { name: 'Bob', posts: 1 }],
        ['carol', null],
      ]),
    );
  });

  it('splits more than 100 keys into several reads', async () => {
    const keys = Array.from({ length: 250 }, (_, i) => `n${i}`);
    const values = await t.run(async () => {
      const numbers = kv.map<number>('numbers');
      // One stored key in each 100-key read.
      await Promise.all([numbers.put('n0', 0), numbers.put('n150', 150), numbers.put('n249', 249)]);
      return numbers.get(keys);
    });

    expect([...values.keys()]).toEqual(keys);
    expect(values.get('n0')).toBe(0);
    expect(values.get('n150')).toBe(150);
    expect(values.get('n249')).toBe(249);
    expect(values.get('n1')).toBeNull();
    expect(values.get('n200')).toBeNull();
  });

  it('returns an empty map for no keys', async () => {
    expect(await t.run(() => kv.get([]))).toEqual(new Map());
  });
});
