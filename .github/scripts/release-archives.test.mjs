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
