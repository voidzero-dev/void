import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path/posix';
import { test } from 'node:test';
import { publicPackages } from './release-policy.ts';
import {
  changesSince,
  checkUpgrade,
  plan,
  prepare,
  upgradeNotes,
  validateCandidate,
} from './release-prepare.ts';

const notes = {
  new: [{ title: 'Sandbox logs', description: 'Shows what a Sandbox logs.', when: 'sandbox' }],
  fixed: [{ title: 'missing request logs', description: 'Some were lost.' }],
  afterwards: [],
};

void test('prepares all public packages without rewriting their dependencies', () => {
  const packages = publicPackages();
  const previous = packages.find((pkg) => pkg.name === 'void').version;
  const next = String(Number(previous.split('.')[0]) + 1) + '.1.0';
  const edits = plan(next, previous, false, notes);
  assert(!edits.has('packages/void/src/cli/client.ts'));
  for (const pkg of packages) {
    const file = 'packages/' + pkg.directory + '/package.json';
    const { voidUpgrade, ...edited } = JSON.parse(edits.get(file));
    const { voidUpgrade: _, ...current } = JSON.parse(readFileSync(file, 'utf8'));
    assert.deepEqual(edited, { ...current, version: next });
    assert.equal(!!voidUpgrade, pkg.name === '@void/platform');
  }
  assert.match(
    plan(next, previous, true, notes).get('packages/void/src/cli/client.ts'),
    new RegExp("MIN_PLATFORM_VERSION = '" + next.replaceAll('.', String.raw`\.`) + "'"),
  );
  assert.throws(() => plan(previous, previous, true, notes));
  assert.throws(() => plan('3.0.0', previous, false, notes), /previously unpublished/);
});

void test('publishes the notes and the versions that can upgrade with @void/platform', () => {
  const previous = publicPackages().find((pkg) => pkg.name === 'void').version;
  const next = String(Number(previous.split('.')[0]) + 1) + '.1.0';
  const { voidUpgrade } = JSON.parse(
    plan(next, previous, false, notes).get('packages/platform/package.json'),
  );
  const { schemaDigest, upgradesFrom, ...published } = voidUpgrade;
  assert.deepEqual(published, notes);
  assert.match(schemaDigest, /^[a-f0-9]{64}$/);
  const { rollbackSafeFrom } = JSON.parse(
    readFileSync('platform/packages/api/drizzle/compatibility.json', 'utf8'),
  );
  assert.equal(Object.values(upgradesFrom).flat().length, rollbackSafeFrom.length);
  for (const { platformVersion, schemaDigest: digest } of rollbackSafeFrom) {
    assert(upgradesFrom[digest].includes(platformVersion));
  }
});

void test('stops a release without upgrade notes, or with notes a platform would misread', async () => {
  await assert.rejects(prepare('99.0.0', 'plan', undefined), /Expected --notes <file>/);
  const dir = mkdtempSync(join(tmpdir(), 'void-notes-'));
  const file = join(dir, 'notes.json');
  const read = (value) => {
    writeFileSync(file, JSON.stringify(value));
    return upgradeNotes(file);
  };
  try {
    assert.deepEqual(read(notes), notes);
    assert.throws(
      () => read({ new: [], fixed: [], afterwards: [] }),
      /notes\.json: expected at least one note/,
    );
    assert.throws(() => read({ ...notes, changed: [] }), /notes\.json: changed: /);
    assert.throws(() => read({ new: notes.new, fixed: [] }), /notes\.json: afterwards: /);
    assert.throws(
      () => read({ ...notes, new: [{ ...notes.new[0], since: '1.0.0' }] }),
      /notes\.json: new\.0\.since: /,
    );
    assert.throws(
      () => read({ ...notes, fixed: [notes.fixed[0], { title: '', description: 'Lost.' }] }),
      /notes\.json: fixed\.1\.title: Expected some text/,
    );
    writeFileSync(file, '{');
    assert.throws(() => upgradeNotes(file), /notes\.json: .*JSON/);
    assert.throws(
      () => read({ ...notes, fixed: [{ ...notes.fixed[0], when: 'sandboxes' }] }),
      /notes\.json: unknown "when" for "missing request logs"/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test('requires explicit rollback compatibility even without migrations', () => {
  const journal = String(readFileSync('platform/packages/api/drizzle/meta/_journal.json', 'utf8'));
  assert.throws(
    () => checkUpgrade(['v99.0.1'], (command) => (command === 'show' ? journal : '')),
    /v99\.0\.1 at schema/,
  );
});

void test('recording rollback compatibility alone keeps the CLI minimum unchanged', () => {
  const manifest = 'platform/packages/api/drizzle/compatibility.json';
  assert.equal(changesSince('previous', () => manifest).server, false);
  assert.equal(
    changesSince('previous', () => manifest + '\nplatform/packages/api/src/schema.ts').server,
    true,
  );
});

void test('checks every patch sharing the prior 1.15 schema before a migration', () => {
  const { entries } = JSON.parse(
    readFileSync('platform/packages/api/drizzle/meta/_journal.json', 'utf8'),
  );
  const previous = JSON.stringify({ entries: entries.filter((entry) => entry.idx <= 71) });
  const history = (command) => (command === 'show' ? previous : '');
  checkUpgrade(['v1.15.1', 'v1.15.0'], history);
  assert.throws(
    () => checkUpgrade(['v1.15.1', 'v1.15.2'], history),
    /v1\.15\.2 at schema 9bf38114/,
  );
});

void test('generates the playground and dashboard configs before a release typecheck', () => {
  /** @type {string[][]} */
  const commands = [];
  validateCandidate(true, (program, ...args) => {
    commands.push([program, ...args]);
  });
  const tasks = commands.filter(([program, action]) => program === 'vp' && action === 'run');
  assert.deepEqual(
    tasks.map((args) => args.at(-1)),
    ['build:all', 'check:types'],
  );
});
