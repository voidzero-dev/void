import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { digest, publicationPlan } from './release-archives.mjs';

const packages = ['void', '@void/platform'].map((name) => ({
  manifest: { name, version: '1.17.0' },
  integrity: 'sha512-' + name,
  tarball: name + '.tgz',
}));
const published = (integrity = 'sha512-void') =>
  Response.json({
    versions: { '1.17.0': { dist: { integrity } } },
    'dist-tags': { latest: '1.17.0' },
  });

void test('binds the complete archive set to the candidate SHA', () => {
  const sha = 'a'.repeat(40);
  const hash = digest(packages, sha);
  assert.notEqual(digest(packages, 'b'.repeat(40)), hash);
  assert.notEqual(digest(packages.slice(1), sha), hash);
  assert.notEqual(digest([{ ...packages[0], integrity: 'changed' }, packages[1]], sha), hash);
});
void test('resumes partial publication only with matching bytes and channel', async () => {
  const plan = await publicationPlan(packages, 'v1.17.0+retry.1', async (url) =>
    url.endsWith('/void') ? published() : Response.json({ versions: {} }),
  );
  assert.deepEqual(plan, { npmTag: 'latest', pending: ['@void/platform.tgz'] });
  await assert.rejects(
    publicationPlan(packages, 'v1.17.0', async () => published('different')),
    /Different archive/,
  );
  await assert.rejects(
    publicationPlan(packages, 'v1.17.0', async () =>
      Response.json({ time: { '1.17.0': 'yesterday' } }),
    ),
    /unpublished/,
  );
  await assert.rejects(
    publicationPlan(packages, 'v1.17.0', async () => new Response(null, { status: 500 })),
    /Registry check failed/,
  );
  await assert.rejects(
    publicationPlan(packages, 'v1.17.1', async () => published()),
    /does not match/,
  );
});

void test('checks registry records concurrently before scheduling any uploads', async () => {
  let started = 0;
  await publicationPlan(packages, 'v1.17.0', async () => {
    started++;
    await Promise.resolve();
    assert.equal(started, packages.length);
    return Response.json({ versions: {} });
  });
});

void test('publishes prerequisites first, keeps the starter last, and stops on a failed batch', async () => {
  const { publishInOrder } = await import('./release-archives.mjs');
  /** @type {Array<[string,string[]]>} */
  const fixtures = [
    ['create-void', []],
    ['void', ['edge']],
    ['edge', ['core']],
    ['md', []],
    ['core', []],
  ];
  const records = fixtures.map(([name, deps]) => ({
    manifest: { name, dependencies: Object.fromEntries(deps.map((d) => [d, '1'])) },
    tarball: name,
  }));
  const events = [];
  await publishInOrder(records, async ({ tarball }) => {
    events.push(tarball);
  });
  assert.deepEqual(events, ['md', 'core', 'edge', 'void', 'create-void']);
  events.length = 0;
  await assert.rejects(
    publishInOrder(records, async ({ tarball }) => {
      if (tarball === 'core') {
        throw new Error('stopped');
      }
      events.push(tarball);
    }),
    /stopped/,
  );
  assert.deepEqual(events, ['md']);
});

void test('starts a dependent as soon as its own prerequisite finishes', async () => {
  const { publishInOrder } = await import('./release-archives.mjs');
  const slow = Promise.withResolvers();
  const started = [];
  const publication = publishInOrder(
    [
      { manifest: { name: 'slow' } },
      { manifest: { name: 'edge' } },
      { manifest: { name: 'isr', dependencies: { edge: '1' } } },
      { manifest: { name: 'create-void' } },
    ],
    async ({ manifest }) => {
      started.push(manifest.name);
      if (manifest.name === 'slow') {
        await slow.promise;
      }
    },
  );
  await setImmediate();
  try {
    assert.deepEqual(started, ['slow', 'edge', 'isr']);
  } finally {
    slow.resolve();
    await publication;
  }
  assert.equal(started.at(-1), 'create-void');
});

void test('limits uploads and drains in-flight requests after failure', async () => {
  const { publishInOrder } = await import('./release-archives.mjs');
  const first = Promise.withResolvers();
  const started = [];
  let finished = 0;
  const publication = publishInOrder(
    Array.from({ length: 8 }, (_, i) => ({ manifest: { name: String(i) } })),
    async ({ manifest }) => {
      started.push(manifest.name);
      if (manifest.name === '0') {
        throw new Error('upload failed');
      }
      await first.promise;
      finished++;
    },
  );
  await setImmediate();
  first.resolve();
  await assert.rejects(publication, /upload failed/);
  assert.deepEqual(started, ['0', '1', '2', '3', '4']);
  assert.equal(finished, 4);
});

void test('does not schedule more uploads when a sibling fails in the same turn', async () => {
  const { publishInOrder } = await import('./release-archives.mjs');
  const started = [];
  await assert.rejects(
    publishInOrder(
      [
        { manifest: { name: 'edge' } },
        { manifest: { name: 'platform' } },
        { manifest: { name: 'isr', dependencies: { edge: '1' } } },
      ],
      async ({ manifest }) => {
        started.push(manifest.name);
        if (manifest.name === 'platform') {
          throw new Error('failed');
        }
      },
    ),
    /failed/,
  );
  assert.deepEqual(started, ['edge', 'platform']);
});
