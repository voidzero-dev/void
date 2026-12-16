import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, readdirSync, renameSync } from 'node:fs';
import { join, resolve } from 'node:path/posix';
import { promisify } from 'node:util';
import { inspectPackage } from './packed-registry.mjs';
import { publicPackages, releasePolicy } from './release-policy.ts';

// Consumers and npm must see the very same bytes, including workspace dependency rewrites.
export function readArchives(dir, pack = false, expected = publicPackages()) {
  if (pack) {
    mkdirSync(dir, { recursive: true });
    const filters = expected.flatMap(({ name }) => ['--filter', name]);
    execFileSync('vp', ['pm', 'pack', '-r', ...filters, '--out', resolve(dir, '%s.tgz')], {
      cwd: join(import.meta.dirname, '../..'),
      stdio: ['ignore', 'ignore', 'inherit'],
      timeout: 300_000,
    });
    // pnpm expands %s to the flattened package name. Keep the existing artifact paths.
    for (const { directory, name } of expected) {
      const filename = name.replace(/^@/, '').replace('/', '-');
      if (filename !== directory) {
        renameSync(join(dir, filename + '.tgz'), join(dir, directory + '.tgz'));
      }
    }
  }
  const packages = expected.map(({ directory, name, version }) => {
    const tarball = resolve(dir, directory + '.tgz');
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
  const checks = await Promise.all(
    packages.map(async ({ manifest: { name, version }, integrity, tarball }) => {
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
        return null;
      }
      assert(!data.time?.[version], name + '@' + version + ' was unpublished');
      return tarball;
    }),
  );
  return { npmTag, pending: checks.filter(Boolean) };
}

// Keep a dependency in remaining until npm accepts it. The starter resolves
// the matching CLI and adapters dynamically, outside its manifest.
/**
 * @template { {manifest: {name: string, dependencies?: object, optionalDependencies?: object, peerDependencies?: object}} } T
 * @param {T[]} packages
 * @param {(pkg: T) => Promise<void>} upload
 */
export async function publishInOrder(packages, upload) {
  const remaining = new Map(packages.map((pkg) => [pkg.manifest.name, pkg]));
  /** @type {Map<string, Promise<void>>} */
  const active = new Map();
  /** @type {unknown[]} */
  const failures = [];
  try {
    while (remaining.size) {
      const ready = [...remaining.values()].filter(({ manifest }) => {
        if (active.has(manifest.name)) {
          return false;
        }
        if (manifest.name === 'create-void') {
          return remaining.size === 1;
        }
        return !Object.keys({
          ...manifest.dependencies,
          ...manifest.optionalDependencies,
          ...manifest.peerDependencies,
        }).some((name) => remaining.has(name));
      });
      for (const pkg of ready.slice(0, 5 - active.size)) {
        const name = pkg.manifest.name;
        active.set(
          name,
          upload(pkg).then(
            () => {
              remaining.delete(name);
              active.delete(name);
            },
            (/** @type {unknown} */ error) => {
              failures.push(error);
            },
          ),
        );
      }
      assert(active.size, 'Circular release dependencies');
      await Promise.race(active.values());
      if (failures.length) {
        throw failures[0];
      }
    }
  } finally {
    // A failed upload stops scheduling. Finish every upload already in flight.
    await Promise.allSettled(active.values());
  }
}

const npm = promisify(execFile);
if (process.argv[1] === import.meta.filename) {
  const [mode, dir] = process.argv.slice(2);
  assert(['pack', 'verify', 'rehearse', 'publish'].includes(mode));
  const packages = readArchives(dir, mode === 'pack');
  const hash = digest(packages, process.env.GITHUB_SHA);
  if (mode === 'pack') {
    console.log('Archive digest', hash);
    if (process.env.GITHUB_OUTPUT) {
      appendFileSync(process.env.GITHUB_OUTPUT, 'digest=' + hash + '\n');
    }
  } else {
    assert.equal(hash, process.env.RELEASE_DIGEST, 'Release archive digest mismatch');
    if (mode === 'publish' || mode === 'rehearse') {
      const dry = mode === 'rehearse';
      if (!dry) {
        assert.equal(process.env.GITHUB_REF_TYPE, 'tag');
      }
      const { npmTag, pending = [] } = dry
        ? releasePolicy('v' + packages[0].manifest.version, publicPackages())
        : await publicationPlan(packages, process.env.GITHUB_REF_NAME);
      const selected = dry ? packages : packages.filter((pkg) => pending.includes(pkg.tarball));
      await publishInOrder(selected, async ({ tarball, integrity, manifest }) => {
        const { stdout } = await npm('npm', [
          'publish',
          tarball,
          '--access',
          'public',
          '--tag',
          npmTag,
          '--ignore-scripts',
          '--registry=https://registry.npmjs.org',
          ...(dry ? ['--dry-run', '--offline', '--json'] : []),
        ]);
        if (dry) {
          const report = JSON.parse(stdout);
          assert.equal((report[manifest.name] ?? report).integrity, integrity);
        }
        console.log(dry ? 'Rehearsed' : 'Published', manifest.name, manifest.version);
      });
    }
  }
}
