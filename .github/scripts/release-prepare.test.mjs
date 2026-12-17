import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { publicPackages } from './release-policy.ts';
import { changesSince, checkUpgrade, plan, validateCandidate } from './release-prepare.ts';

void test('prepares all public packages without rewriting their dependencies', () => {
  const packages = publicPackages();
  const previous = packages.find((pkg) => pkg.name === 'void').version;
  const next = String(Number(previous.split('.')[0]) + 1) + '.1.0';
  const edits = plan(next, previous, false);
  assert(!edits.has('packages/void/src/cli/client.ts'));
  for (const pkg of packages) {
    const file = 'packages/' + pkg.directory + '/package.json';
    assert.deepEqual(JSON.parse(edits.get(file)), {
      ...JSON.parse(readFileSync(file, 'utf8')),
      version: next,
    });
  }
  assert.match(
    plan(next, previous, true).get('packages/void/src/cli/client.ts'),
    new RegExp("MIN_PLATFORM_VERSION = '" + next.replaceAll('.', String.raw`\.`) + "'"),
  );
  assert.throws(() => plan(previous, previous, true));
  assert.throws(() => plan('3.0.0', previous, false), /previously unpublished/);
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
