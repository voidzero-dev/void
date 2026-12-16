import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path/posix';
import { inspectPackage } from './packed-registry.mjs';
import { publicPackages, releasePolicy } from './release-policy.ts';

// Consumers and npm must see the very same bytes, including workspace dependency rewrites.
export function readArchives(dir, pack = false, expected = publicPackages()) {
  if (pack) {
    mkdirSync(dir, { recursive: true });
  }
  const packages = expected.map(({ directory, name, version }) => {
    const tarball = resolve(dir, directory + '.tgz');
    if (pack) {
      execFileSync('vp', ['pm', 'pack', '--out', tarball], {
        cwd: join(import.meta.dirname, '../../packages', directory),
        timeout: 300_000,
      });
    }
    const pkg = inspectPackage(tarball);
    assert.equal(pkg.manifest.name, name);
    assert.equal(pkg.manifest.version, version);
    return pkg;
  });
  assert.deepEqual(readdirSync(dir).sort(), expected.map((p) => p.directory + '.tgz').sort());
  return packages;
}

/** @param {Array<{integrity: string}>} packages */
export function digest(packages, sha) {
  assert.match(sha, /^[a-f0-9]{40}$/);
  const hash = createHash('sha256')
    .update(JSON.stringify([sha, ...packages.map((p) => p.integrity)]))
    .digest('hex');
  return String(hash);
}

/** @param {Array<{manifest: {name: string, version: string}, integrity: string, tarball: string}>} packages */
export async function publicationPlan(packages, tag, request = fetch) {
  const { npmTag } = releasePolicy(
    tag,
    packages.map((p) => p.manifest),
  );
  const pending = [];
  for (const {
    manifest: { name, version },
    integrity,
    tarball,
  } of packages) {
    const response = await request('https://registry.npmjs.org/' + name.replace('/', '%2f'), {
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok && response.status !== 404) {
      throw new Error('Registry check failed for ' + name + ': ' + response.status);
    }
    const data = response.ok ? await response.json() : {};
    const published = data.versions?.[version];
    if (published) {
      assert.equal(
        published.dist.integrity,
        integrity,
        'Different archive already published for ' + name,
      );
      assert.equal(data['dist-tags'][npmTag], version, 'Check the existing npm tag for ' + name);
      continue;
    }
    assert(!data.time?.[version], name + '@' + version + ' was unpublished');
    pending.push(tarball);
  }
  return { npmTag, pending };
}

if (process.argv[1] === import.meta.filename) {
  const [mode, dir] = process.argv.slice(2);
  assert(['pack', 'verify', 'publish'].includes(mode));
  const packages = readArchives(dir, mode === 'pack');
  const hash = digest(packages, process.env.GITHUB_SHA);
  if (mode === 'pack') {
    console.log('Archive digest', hash);
    if (process.env.GITHUB_OUTPUT) {
      appendFileSync(process.env.GITHUB_OUTPUT, 'digest=' + hash + '\n');
    }
  } else {
    assert.equal(hash, process.env.RELEASE_DIGEST, 'Release archive digest mismatch');
    if (mode === 'publish') {
      assert.equal(process.env.GITHUB_REF_TYPE, 'tag');
      const { pending, npmTag } = await publicationPlan(packages, process.env.GITHUB_REF_NAME);
      for (const file of pending) {
        execFileSync(
          'npm',
          [
            'publish',
            file,
            '--access',
            'public',
            '--tag',
            npmTag,
            '--ignore-scripts',
            '--registry=https://registry.npmjs.org',
          ],
          { stdio: 'inherit' },
        );
      }
    }
  }
}
