import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path/posix';
import { PLATFORM_CAPABILITY_NAMES } from '../../packages/platform/src/features.ts';
import { platformDatabaseSchemaDigest } from '../../packages/platform/src/installer.ts';
import { parsePlatformReleaseNotes } from '../../platform/packages/api/src/platform-release-notes.ts';
import type {
  PlatformReleaseNotes,
  PlatformReleaseUpgrade,
} from '../../platform/packages/api/src/platform-release-notes.ts';
import { publicPackages, releasePolicy } from './release-policy.ts';

const pins = 'platform/packages/api/src/security/scanner-images.json';
const client = 'packages/void/src/cli/client.ts';
const read = (file: string) => readFileSync(file, 'utf8');
const git = (...args: Array<string>) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const run = (command: string, ...args: Array<string>) =>
  execFileSync(command, args, { stdio: 'inherit' });
const json = (file: string) => JSON.parse(read(file)) as Record<string, unknown>;

export function changesSince(
  tag: string,
  readHistory: (...args: Array<string>) => string = git,
): { server: boolean; scanner: boolean } {
  const files = readHistory('diff', '--name-only', tag, 'HEAD').split('\n');
  const scanner = files.some((file) =>
    /^(platform\/packages\/security-scanner\/|platform\/scripts\/publish-security-scanner-images\.ts$|pnpm-lock.yaml$|pnpm-workspace.yaml$|\.node-version$)/.test(
      file,
    ),
  );
  return {
    scanner,
    server: files.some(
      (file) =>
        /^platform\/packages\//.test(file) &&
        file !== 'platform/packages/api/drizzle/compatibility.json' &&
        !file.includes('/test/') &&
        !file.endsWith('.md'),
    ),
  };
}

const drizzle = 'platform/packages/api/drizzle/';
type Migration = { idx: number; tag: string; when: number };
type Compatibility = {
  lineage: string;
  rollbackSafeFrom: Array<{ platformVersion: string; schemaDigest: string }>;
};

const schemaDigest = (lineage: string, entries: Array<Migration>) =>
  platformDatabaseSchemaDigest(
    lineage,
    entries.map(({ idx, tag, when }) => ({
      index: idx,
      tag,
      timestampMillis: when,
      sha256: createHash('sha256')
        .update(readFileSync(drizzle + tag + '.sql'))
        .digest('hex'),
    })),
  );

// Post-success rollback checks the exact version and digest even without new SQL.
export function checkUpgrade(
  tags: Array<string>,
  readHistory: (...args: Array<string>) => string = git,
): void {
  const journal = drizzle + 'meta/_journal.json';
  const { lineage, rollbackSafeFrom } = json(drizzle + 'compatibility.json') as Compatibility;
  const previous = readHistory('show', tags[0] + ':' + journal);
  const { entries } = JSON.parse(previous) as { entries: Array<Migration> };
  const current = json(journal).entries as Array<Migration>;
  assert.deepEqual(current.slice(0, entries.length), entries, 'Released migrations changed');
  assert.equal(
    readHistory(
      'diff',
      '--name-only',
      '--diff-filter=MD',
      tags[0],
      'HEAD',
      '--',
      drizzle + '*.sql',
    ),
    '',
    'Released SQL changed',
  );
  const digest = schemaDigest(lineage, entries);
  const missing = [];
  for (const tag of tags) {
    if (readHistory('show', tag + ':' + journal) !== previous) {
      break;
    }
    if (
      !rollbackSafeFrom.some(
        (edge) => edge.platformVersion === tag.slice(1) && edge.schemaDigest === digest,
      )
    ) {
      missing.push(tag);
    }
  }
  assert(
    !missing.length,
    'Verify upgrades and record compatibility.json for ' +
      missing.join(', ') +
      ' at schema ' +
      digest,
  );
}

const gh = (...args: Array<string>) => execFileSync('gh', args, { encoding: 'utf8' }).trim();

function scannerPins(sha: string): string {
  const file = 'platform-security-scanner-images.yml';
  const url = gh('workflow', 'run', file, '--ref', 'main');
  console.log(url);
  const id = /\/actions\/runs\/(\d+)/.exec(url)?.[1];
  assert(id, 'Expected a scanner workflow run URL');
  run('gh', 'run', 'watch', id, '--exit-status', '--interval', '10');
  assert.equal(gh('run', 'view', id, '--json', 'headSha', '--jq', '.headSha'), sha);
  const dir = mkdtempSync(join(tmpdir(), 'void-pins-'));
  try {
    run('gh', 'run', 'download', id, '--name', 'scanner-pins-' + sha, '--dir', dir);
    const next = json(join(dir, 'scanner-images.json')) as Record<
      string,
      { repository: string; digest: string }
    >;
    const old = json(pins) as typeof next;
    for (const key of Object.keys(old)) {
      assert.equal(next[key].repository, old[key].repository);
      assert.match(next[key].digest, /^sha256:[a-f0-9]{64}$/);
      old[key].digest = next[key].digest;
    }
    return JSON.stringify(old, null, 2) + '\n';
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function available(version: string): Promise<void> {
  await Promise.all(
    publicPackages().map(async ({ name }) => {
      const response = await fetch('https://registry.npmjs.org/' + name.replace('/', '%2f'), {
        signal: AbortSignal.timeout(20_000),
        cache: 'no-store',
      });
      if (response.status === 404) {
        return;
      }
      assert(response.ok, 'Registry unavailable for ' + name);
      const data = (await response.json()) as {
        versions: Record<string, unknown>;
        time: Record<string, string>;
      };
      assert(
        !data.versions[version] && !data.time[version],
        name + '@' + version + ' already used',
      );
    }),
  );
}

/** The notes that administrators read before they upgrade a platform to the release. */
export function upgradeNotes(file: string | undefined): PlatformReleaseNotes {
  assert(
    file,
    'Expected --notes <file>: a JSON file that says what the release changes for a platform. ' +
      'See platform/meta/operations.md#write-the-upgrade-notes',
  );
  try {
    const notes = parsePlatformReleaseNotes(json(file));
    const all = [...notes.new, ...notes.fixed, ...notes.afterwards];
    assert(all.length, 'expected at least one note');
    for (const { title, when } of all) {
      assert(
        when === undefined || (PLATFORM_CAPABILITY_NAMES as ReadonlyArray<string>).includes(when),
        'unknown "when" for "' + title + '". Use one of ' + PLATFORM_CAPABILITY_NAMES.join(', '),
      );
    }
    return notes;
  } catch (error) {
    throw new Error('Invalid upgrade notes in ' + file + ': ' + (error as Error).message, {
      cause: error,
    });
  }
}

function upgradeRecord(notes: PlatformReleaseNotes): PlatformReleaseUpgrade {
  const { lineage, rollbackSafeFrom } = json(drizzle + 'compatibility.json') as Compatibility;
  const upgradesFrom: Record<string, Array<string>> = {};
  for (const { platformVersion, schemaDigest: digest } of rollbackSafeFrom) {
    (upgradesFrom[digest] ??= []).push(platformVersion);
  }
  const { entries } = json(drizzle + 'meta/_journal.json') as { entries: Array<Migration> };
  return { ...notes, schemaDigest: schemaDigest(lineage, entries), upgradesFrom };
}

export function plan(
  version: string,
  previous: string,
  server: boolean,
  notes: PlatformReleaseNotes,
): Map<string, string> {
  const packages = publicPackages();
  releasePolicy(
    'v' + version,
    packages.map((pkg) => ({ ...pkg, version })),
  );
  assert(
    /^\d+\.\d+\.\d+$/.test(version) && version.localeCompare(previous, 'en', { numeric: true }) > 0,
    'Expected a newer stable version',
  );
  const changes = new Map<string, string>();
  for (const pkg of packages) {
    const file = 'packages/' + pkg.directory + '/package.json';
    const text = read(file);
    const bumped = text.replace('"version": "' + pkg.version + '"', '"version": "' + version + '"');
    const manifest = JSON.parse(bumped) as Record<string, unknown>;
    assert.deepEqual(manifest, { ...json(file), version });
    const next =
      pkg.name === '@void/platform'
        ? JSON.stringify({ ...manifest, voidUpgrade: upgradeRecord(notes) }, null, 2) + '\n'
        : bumped;
    if (next !== text) {
      changes.set(file, next);
    }
  }
  const root = read('scripts/docs-cli.mjs');
  const docs = root.replace(/void@[\d.]+/, 'void@' + previous);
  assert(docs.includes('void@' + previous));
  if (docs !== root) {
    changes.set('scripts/docs-cli.mjs', docs);
  }
  if (server) {
    const text = read(client);
    const next = text.replace(
      /export const MIN_PLATFORM_VERSION = '[\d.]+';/,
      "export const MIN_PLATFORM_VERSION = '" + version + "';",
    );
    assert(next.includes("export const MIN_PLATFORM_VERSION = '" + version + "';"));
    if (next !== text) {
      changes.set(client, next);
    }
  }
  return changes;
}

export function validateCandidate(
  server: boolean,
  execute: (command: string, ...args: Array<string>) => void,
): void {
  // Playground and dashboard typechecks extend configs generated by their builds.
  execute('vp', 'run', '--cache', server ? 'build:all' : 'build');
  execute(
    'vp',
    'test',
    'run',
    'packages/void/test/unit/release-policy.test.ts',
    'packages/void/test/unit/client-platform-version.test.ts',
    'packages/void/test/unit/platform-database-migrations.test.ts',
    'packages/void/test/unit/platform-management-upgrade.test.ts',
    'packages/void/test/unit/platform-rollback.test.ts',
  );
  if (server) {
    execute('vp', 'run', '--cache', 'check:types');
  }
}

function rehearse(sha: string, changes: Map<string, string>, server: boolean): void {
  const dir = mkdtempSync(join(tmpdir(), 'void-release-'));
  try {
    const archive = join(dir, 'source.tar');
    run('git', 'archive', '--output', archive, sha);
    run('tar', '-xf', archive, '-C', dir);
    for (const [path, text] of changes) {
      writeFileSync(join(dir, path), text);
    }
    const output = join(dir, 'pack-output');
    const env = { ...process.env, VOID_PLATFORM_SOURCE_REVISION: sha, GITHUB_SHA: sha };
    execFileSync('vp', ['install', '--frozen-lockfile'], {
      cwd: dir,
      stdio: 'inherit',
      env: { ...env, GITHUB_ACTIONS: 'true' },
    });
    execFileSync(process.execPath, ['--test', '.github/scripts/release-*.test.mjs'], {
      cwd: dir,
      stdio: 'inherit',
      env,
    });
    validateCandidate(server, (command, ...args) =>
      execFileSync(command, args, {
        cwd: dir,
        stdio: 'inherit',
        env,
      }),
    );
    const script = '.github/scripts/release-archives.mjs';
    const packages = join(dir, 'archives');
    execFileSync(process.execPath, [script, 'pack', packages], {
      cwd: dir,
      stdio: 'inherit',
      env: { ...env, GITHUB_OUTPUT: output },
    });
    const digest = /^digest=([a-f0-9]{64})$/m.exec(read(output))?.[1];
    assert(digest);
    execFileSync(process.execPath, [script, 'rehearse', packages], {
      cwd: dir,
      stdio: 'inherit',
      env: { ...env, RELEASE_DIGEST: digest },
    });
    console.log(
      'Mock release passed. Scanner images, deployments, tags and npm uploads were skipped.',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function prepare(
  version: string,
  mode: 'plan' | 'mock' | 'prepare',
  notesFile: string | undefined,
): Promise<string | undefined> {
  const notes = upgradeNotes(notesFile);
  assert.equal(git('branch', '--show-current'), 'main');
  if (mode !== 'plan') {
    assert.equal(git('status', '--porcelain'), '', 'Start with a clean checkout');
  }
  if (mode === 'prepare') {
    run('git', 'fetch', 'origin', 'main', 'prod', '--tags');
    assert.equal(
      git('rev-parse', 'origin/main'),
      git('rev-parse', 'HEAD'),
      'Start from the current origin/main',
    );
  }
  const sha = git('rev-parse', 'HEAD');
  assert.equal(git('tag', '-l', 'v' + version), '', 'Release tag already exists');
  const tags = git('tag', '--merged', 'HEAD', '--sort=-version:refname')
    .split('\n')
    .filter((tag) => /^v\d+\.\d+\.\d+$/.test(tag));
  assert(tags.length, 'Missing release history');
  const { server, scanner } = changesSince(tags[0]);
  const changes = plan(version, tags[0].slice(1), server, notes);
  // A replacement candidate at the same npm version still needs a fresh staging run.
  changes.set(
    '.github/release.json',
    JSON.stringify({ version, previous: tags[0], source: sha }, null, 2) + '\n',
  );
  checkUpgrade(tags);
  await available(version);
  console.log({ sha, version, previous: tags[0], server, scanner, files: [...changes.keys()] });
  if (mode === 'plan') {
    return;
  }
  if (mode === 'mock') {
    rehearse(sha, changes, server);
    return;
  }
  assert.equal(mode, 'prepare');
  if (scanner) {
    changes.set(pins, scannerPins(sha));
  }
  assert.equal(git('rev-parse', 'HEAD'), sha);
  assert.equal(git('status', '--porcelain'), '');
  for (const [path, text] of changes) {
    writeFileSync(path, text);
  }
  validateCandidate(server, run);
  assert.equal(git('rev-parse', 'HEAD'), sha);
  assert.equal(git('branch', '--show-current'), 'main');
  run('git', 'diff', '--check');
  run('git', 'add', '--', ...changes.keys());
  run('git', 'commit', '-m', 'Release ' + version + '.', '--', ...changes.keys());
  const candidate = git('rev-parse', 'HEAD');
  run('git', 'push', 'origin', candidate + ':refs/heads/main');
  console.log(
    'Candidate ' + candidate + '. Wait for staging, CI and packed consumers before shipping.',
  );
  return candidate;
}
