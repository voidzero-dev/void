import assert from 'node:assert/strict';
import { test } from 'node:test';
import { verifyCandidate, verifyLive } from './release-gate.ts';

const sha = 'a'.repeat(40);
const previous = 'b'.repeat(40);
const digest = 'c'.repeat(64);
function fixture(published = false) {
  const data = new Map();
  function workflow(file, id, names, branch = 'main') {
    const run = {
      id,
      head_sha: sha,
      head_branch: branch,
      path: '.github/workflows/' + file,
      head_repository: { full_name: 'voidzero-dev/void' },
      event: 'push',
      status: 'completed',
      conclusion: 'success',
    };
    data.set(
      'actions/workflows/' +
        file +
        '/runs?event=push&branch=' +
        branch +
        '&head_sha=' +
        sha +
        '&per_page=1',
      { workflow_runs: [run] },
    );
    data.set('actions/runs/' + id + '/jobs?filter=latest&per_page=100', {
      jobs: names.map((name) => ({ name, conclusion: 'success' })),
    });
    return run;
  }
  const ci = workflow('ci.yml', 1, [
    'done',
    'live-e2e',
    'build and typecheck (windows-latest)',
    'build and typecheck (ubuntu-latest)',
    ...['unit', '1/2', '2/2'].map((s) => 'test (ubuntu-latest, ' + s + ')'),
    ...['unit', '1/6', '2/6', '3/6', '4/6', '5/6', '6/6'].map(
      (s) => 'test (windows-latest, ' + s + ')',
    ),
  ]);
  workflow('platform-deploy-staging.yml', 2, [
    'ci / production-baseline',
    ...[1, 2, 3].map((i) => 'ci / schema-compat (' + i + '/3)'),
    'ci / postgres-concurrency',
    'ci / lint-build-check',
    'ci / test (platform-unit)',
    'smoke-test / smoke-test',
    'Deploy staging against ' + previous,
    ...[1, 2, 3].map((i) => 'ci / test (platform-api-integration, ' + i + '/3)'),
  ]);
  const names = ['Verified packages 42'];
  for (const os of ['ubuntu-latest', 'macos-latest']) {
    for (const pm of ['npm', 'pnpm']) {
      for (const target of ['react', 'vue', 'svelte', 'solid', 'vite-plus']) {
        names.push('Packed (' + os + ', ' + pm + ', ' + target + ')');
      }
    }
  }
  workflow('prepublish-test.yml', 3, names);
  workflow('platform-deploy.yml', 4, ['Promote packages 42'], 'prod');
  const artifact = {
    id: 42,
    name: 'packages-1-' + digest,
    expired: false,
    workflow_run: { id: 3, head_sha: sha },
  };
  data.set('actions/artifacts/42', artifact);
  const checks = [
    ['Void Build', 3_113_472],
    ['Workers Builds: void-cloud', 85_455],
    ['Socket Security: Project Report', 156_372],
  ].map(([name, id]) => ({ name, app: { id }, conclusion: 'success' }));
  data.set('commits/' + sha + '/check-runs?filter=latest&per_page=100', { check_runs: checks });
  data.set('deployments?environment=Prod&per_page=100', [
    { id: 5, environment: 'Prod', sha: published ? sha : previous },
  ]);
  data.set('deployments/5/statuses?per_page=1', [{ state: 'success' }]);
  for (const branch of ['main', 'prod']) {
    data.set('git/ref/heads/' + branch, { object: { sha } });
  }
  return {
    ci,
    artifact,
    checks,
    data,
    get: async (path) => {
      assert(data.has(path), path);
      return /** @type {unknown} */ (data.get(path));
    },
  };
}
void test('promotion checks the tested baseline, publication checks the successful deployment', async () => {
  const expected = { artifact: 42, digest, run: 3 };
  assert.deepEqual(await verifyCandidate(sha, 'promote', fixture().get), expected);
  assert.deepEqual(await verifyCandidate(sha, 'publish', fixture(true).get), expected);
  await assert.rejects(
    verifyCandidate(sha, 'promote', fixture(true).get),
    /Deploy staging against/,
  );
  await assert.rejects(verifyCandidate(sha, 'publish', fixture().get), /last successful/);
});
for (const [problem, change] of Object.entries({
  'PR run': (f) => {
    f.ci.event = 'pull_request';
  },
  'different SHA': (f) => {
    f.ci.head_sha = previous;
  },
  fork: (f) => {
    f.ci.head_repository.full_name = 'example/void';
  },
  'wrong workflow': (f) => {
    f.ci.path = 'other';
  },
  'failed rerun': (f) => {
    f.ci.conclusion = 'failure';
  },
  'skipped smoke test': (f) => {
    f.data
      .get('actions/runs/2/jobs?filter=latest&per_page=100')
      .jobs.find((job) => job.name === 'smoke-test / smoke-test').conclusion = 'skipped';
  },
  'incomplete Windows suite': (f) => {
    f.data.get('actions/runs/1/jobs?filter=latest&per_page=100').jobs.pop();
  },
  'partial matrix': (f) => {
    f.data.get('actions/runs/3/jobs?filter=latest&per_page=100').jobs.pop();
  },
  'unrelated app': (f) => {
    f.checks[0].app.id = 0;
  },
  'expired packages': (f) => {
    f.artifact.expired = true;
  },
  'foreign archive': (f) => {
    f.artifact.workflow_run.id = 99;
  },
  'main moved': (f) => {
    f.data.get('git/ref/heads/main').object.sha = previous;
  },
  'prod moved': (f) => {
    f.data.get('git/ref/heads/prod').object.sha = previous;
  },
})) {
  void test('rejects ' + problem, async () => {
    const f = fixture();
    change(f);
    await assert.rejects(verifyCandidate(sha, 'promote', f.get));
  });
}
void test('rejects a replaced archive after rollout and a stale platform version', async () => {
  const f = fixture(true);
  f.data.get('actions/runs/4/jobs?filter=latest&per_page=100').jobs[0].name = 'Promote packages 99';
  await assert.rejects(verifyCandidate(sha, 'publish', f.get), /Promote packages/);
  await assert.rejects(
    verifyLive('1.17.0', async () => Response.json({ platformVersion: '1.16.0' })),
    /version differs/,
  );
});

void test('requires every compatibility shard against the deployed baseline', async () => {
  const f = fixture();
  const { jobs } = f.data.get('actions/runs/2/jobs?filter=latest&per_page=100');
  jobs.find((job) => job.name === 'ci / schema-compat (2/3)').conclusion = 'skipped';
  await assert.rejects(verifyCandidate(sha, 'ready', f.get), /schema-compat/);
});
