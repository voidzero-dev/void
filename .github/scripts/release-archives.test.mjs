import assert from 'node:assert/strict';
import { test } from 'node:test';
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
