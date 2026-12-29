import { expect, it } from 'vite-plus/test';
import { runInWorkerd } from '../workerd.ts';

it('reads an index segment list through a range past the end of a small object in workerd', async () => {
  const result = await runInWorkerd(`
import { deploymentAssetIndexKey, readAssetIndexSegments } from './asset-segments/deployment-index.ts';
export default {
  async fetch(request, env) {
    // Smaller than the first ranged read, as nearly every index is.
    await env.RELEASES.put(
      deploymentAssetIndexKey('p', 'small'),
      JSON.stringify({ v: 1, segments: ['asset-segments/p/a.b'], files: [['/a.js', 'h', 1, 0, 0]] }),
    );
    // A list longer than the first ranged read.
    const segments = Array.from({ length: 2000 }, (_, n) => 'assets/p/' + String(n).padStart(32, '0'));
    await env.RELEASES.put(deploymentAssetIndexKey('p', 'long'), JSON.stringify({ v: 1, segments, files: [] }));
    return Response.json({
      small: await readAssetIndexSegments(env.RELEASES, 'p', 'small'),
      long: (await readAssetIndexSegments(env.RELEASES, 'p', 'long')).length,
    });
  },
};
`);

  expect(result).toEqual({ small: ['asset-segments/p/a.b'], long: 2000 });
});
