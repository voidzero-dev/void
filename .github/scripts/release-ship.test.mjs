import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ship, waitForPublication } from './release.ts';

const sha = 'a'.repeat(40);
const previous = 'b'.repeat(40);
function rehearsal(failure, prod = previous, tagged = false) {
  const events = [];
  function record(event) {
    events.push(event);
    if (event === failure) {
      throw new Error(event);
    }
  }
  const actions = {
    git(command, ...args) {
      switch (command) {
        case 'branch':
          return 'main';
        case 'status':
          return '';
        case 'rev-parse':
          return sha;
        case 'log':
          return 'Release 1.17.0.';
        case 'ls-remote':
          assert.deepEqual(args, ['origin', 'refs/heads/prod', 'refs/tags/v1.17.0']);
          return (tagged ? previous + '\trefs/tags/v1.17.0\n' : '') + prod + '\trefs/heads/prod';
        case 'tag':
          if (args[0] === '-a') {
            assert.equal(args[2], sha);
            record('tag');
          }
          return '';
        case 'push':
          record(args[1]);
          return '';
        default:
          throw new Error(command);
      }
    },
    available: async () => {
      record('available');
    },
    verify: async (commit, mode) => {
      assert.equal(commit, sha);
      record(mode);
    },
    live: async (version) => {
      assert.equal(version, '1.17.0');
      record('live');
    },
    wait: async (file, commit) => {
      assert.equal(commit, sha);
      record(file);
    },
  };
  return { events, actions };
}
void test('promotes exactly the reviewed SHA, then tags only after production verification', async () => {
  const { actions, events } = rehearsal();
  await ship(sha, '1.17.0', actions);
  assert.deepEqual(events, [
    'available',
    'ready',
    sha + ':refs/heads/prod',
    'platform-deploy.yml',
    'publish',
    'live',
    'tag',
    'refs/tags/v1.17.0',
    'publish.yml',
  ]);
});
for (const step of ['available', 'ready', 'platform-deploy.yml', 'publish', 'live']) {
  void test('stops before tagging on failure of ' + step, async () => {
    const { actions, events } = rehearsal(step);
    await assert.rejects(ship(sha, '1.17.0', actions), { message: step });
    assert(events.includes(step));
    if (step === 'available' || step === 'ready') {
      assert(!events.includes(sha + ':refs/heads/prod'));
    }
    assert(!events.includes('tag'));
  });
}
void test('rejects a remote release tag before any push', async () => {
  const { actions, events } = rehearsal(null, previous, true);
  await assert.rejects(ship(sha, '1.17.0', actions), /Release tag already exists/);
  assert.deepEqual(events, []);
});

void test('overlaps independent checks on both sides of the production push', async () => {
  const { actions, events } = rehearsal();
  await ship(sha, '1.17.0', {
    ...actions,
    async available() {
      await actions.available();
      assert(events.includes('ready'));
    },
    async verify(commit, mode) {
      await actions.verify(commit, mode);
      if (mode === 'publish') {
        assert(events.includes('live'));
      }
    },
  });
});
void test('resumes an interrupted rollout without a second production push', async () => {
  const { actions, events } = rehearsal(null, sha);
  await ship(sha, '1.17.0', actions);
  assert(!events.includes(sha + ':refs/heads/prod'));
  assert(events.includes('live'));
});
void test('stops when the local commit differs from the approved SHA', async () => {
  const { actions, events } = rehearsal();
  await assert.rejects(ship(previous, '1.17.0', actions));
  assert.deepEqual(events, []);
});

void test('publication finishes independently of the registry check and rejects cancelled runs', async () => {
  const response = (conclusion, jobs) => async (path) =>
    path.endsWith('/jobs?filter=latest') ? { jobs } : { status: 'completed', conclusion };
  await waitForPublication(
    1,
    response(null, [
      { name: 'publish', conclusion: 'success' },
      { name: 'Verify npm propagation', conclusion: null },
    ]),
  );
  await assert.rejects(waitForPublication(1, response('cancelled', [])), /cancelled/);
  await assert.rejects(
    waitForPublication(1, response('failure', [{ name: 'publish', conclusion: 'failure' }])),
    /failure/,
  );
});
