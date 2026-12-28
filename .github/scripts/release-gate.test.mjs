import assert from 'node:assert/strict';
import { test } from 'node:test';
import { verifyCandidate, verifyLive, waitForCandidate } from './release-gate.ts';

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
    'test (ubuntu-latest, unit)',
    ...Array.from({ length: 6 }, (_, i) => 'test (ubuntu-latest, ' + (i + 1) + '/6)'),
    ...[1, 2, 3].map((i) => 'test (windows-latest, unit ' + i + '/3)'),
    ...Array.from({ length: 14 }, (_, i) => 'test (windows-latest, ' + (i + 1) + '/14)'),
  ]);
  const staging = workflow('platform-deploy-staging.yml', 2, [
    'ci / production-baseline',
    ...[1, 2, 3, 4, 5, 6].map((i) => 'ci / schema-compat (' + i + '/6)'),
    'ci / postgres-concurrency',
    'ci / lint-build-check',
    'ci / test (platform-unit)',
    'rollout / smoke-test / smoke-test',
    'rollout / Deploy staging against ' + previous,
    ...[1, 2, 3].map((i) => 'ci / test (platform-api-integration, ' + i + '/3)'),
  ]);
  const names = ['Verified packages 42'];
  for (const os of ['ubuntu-latest', 'macos-latest']) {
    for (const pm of os === 'macos-latest' ? ['npm+pnpm'] : ['npm', 'pnpm']) {
      for (const target of ['react', 'vue', 'svelte', 'solid']) {
        names.push('Packed (' + os + ', ' + pm + ', ' + target + ')');
      }
    }
  }
  const packed = workflow('prepublish-test.yml', 3, names);
  const runs = [ci, staging, packed];
  data.set('actions/runs?event=push&branch=main&head_sha=' + sha + '&per_page=100', {
    workflow_runs: runs,
  });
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
  ].map(([name, id]) => ({ name, app: { id }, status: 'completed', conclusion: 'success' }));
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
    runs,
    artifact,
    checks,
    data,
    get: async (path) => {
      assert(data.has(path), path);
      return /** @type {unknown} */ (structuredClone(data.get(path)));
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

for (const mode of ['promote', 'publish']) {
  void test(mode + ' waits for a new Workers Build on the same commit', async () => {
    const f = fixture(mode === 'publish');
    const build = f.checks[1];
    Object.assign(build, { status: 'queued', conclusion: null });
    let waits = 0;
    const result = await verifyCandidate(sha, mode, f.get, async () => {
      if (++waits === 1) {
        build.status = 'in_progress';
      } else {
        Object.assign(build, { status: 'completed', conclusion: 'success' });
      }
    });
    assert.equal(waits, 2);
    assert.equal(result.artifact, 42);
  });
}

void test('a failed Workers Build blocks deployment even after an earlier success', async () => {
  const f = fixture();
  f.checks.unshift({ ...f.checks[1], status: 'in_progress', conclusion: null });
  let waits = 0;
  await assert.rejects(
    verifyCandidate(sha, 'promote', f.get, async () => {
      waits++;
      Object.assign(f.checks[0], { status: 'completed', conclusion: 'failure' });
    }),
    /Workers Builds: void-cloud/,
  );
  assert.equal(waits, 1);
});

void test('bounds the wait for Workers Builds and keeps readiness immediate', async () => {
  const f = fixture();
  Object.assign(f.checks[1], { status: 'in_progress', conclusion: null });
  let elapsed = 0;
  const wait = async (ms) => {
    elapsed += ms;
    assert(elapsed <= 180_000);
  };
  await assert.rejects(verifyCandidate(sha, 'ready', f.get, wait), /Workers Builds/);
  assert.equal(elapsed, 0);
  await assert.rejects(verifyCandidate(sha, 'promote', f.get, wait), /Workers Builds/);
  assert.equal(elapsed, 180_000);
});

void test('checks the production ref after waiting for Cloudflare', async () => {
  const f = fixture();
  Object.assign(f.checks[1], { status: 'in_progress', conclusion: null });
  await assert.rejects(
    verifyCandidate(sha, 'promote', f.get, async () => {
      Object.assign(f.checks[1], { status: 'completed', conclusion: 'success' });
      f.data.get('git/ref/heads/prod').object.sha = previous;
    }),
    /prod moved/,
  );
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
  'skipped staging deployment': (f) => {
    const { jobs } = f.data.get('actions/runs/2/jobs?filter=latest&per_page=100');
    jobs.find((job) => job.name === 'rollout / Deploy staging against ' + previous).conclusion =
      'skipped';
  },
  'superseded rollout with skipped smoke test': (f) => {
    f.data
      .get('actions/runs/2/jobs?filter=latest&per_page=100')
      .jobs.find((job) => job.name === 'rollout / smoke-test / smoke-test').conclusion = 'skipped';
  },
  'missing Windows unit shard': (f) => {
    const { jobs } = f.data.get('actions/runs/1/jobs?filter=latest&per_page=100');
    jobs.find((job) => job.name === 'test (windows-latest, unit 3/3)').conclusion = 'skipped';
  },
  'incomplete Windows integration suite': (f) => {
    f.data.get('actions/runs/1/jobs?filter=latest&per_page=100').jobs.pop();
  },
  'macOS testing only one package manager': (f) => {
    const { jobs } = f.data.get('actions/runs/3/jobs?filter=latest&per_page=100');
    jobs.find((job) => job.name === 'Packed (macos-latest, npm+pnpm, react)').name =
      'Packed (macos-latest, npm, react)';
  },
  'partial matrix': (f) => {
    f.data.get('actions/runs/3/jobs?filter=latest&per_page=100').jobs.pop();
  },
  'unrelated app': (f) => {
    f.checks[0].app.id = 0;
  },
  'missing Workers Build': (f) => {
    f.checks.splice(1, 1);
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
  jobs.find((job) => job.name === 'ci / schema-compat (6/6)').conclusion = 'skipped';
  await assert.rejects(verifyCandidate(sha, 'ready', f.get), /schema-compat/);
});

void test('production can build while Cloudflare rebuilds but cannot deploy or publish', async () => {
  const f = fixture();
  Object.assign(f.checks[1], { status: 'in_progress', conclusion: null });
  const noWait = async () => {
    throw new Error('preflight should not wait on a repeated build');
  };
  const result = await verifyCandidate(sha, 'preflight', f.get, noWait);
  assert.equal(result.artifact, 42);
  await assert.rejects(
    verifyCandidate(sha, 'promote', f.get, async () => {
      Object.assign(f.checks[1], { status: 'completed', conclusion: 'failure' });
    }),
    /Workers Builds/,
  );
  await assert.rejects(verifyCandidate(sha, 'preflight', f.get, noWait), /Workers Builds/);
  f.checks.splice(1, 1);
  await assert.rejects(verifyCandidate(sha, 'preflight', f.get, noWait), /Workers Builds/);
});

void test('production build preflight still requires a tested release against the live baseline', async () => {
  const f = fixture(true);
  Object.assign(f.checks[1], { status: 'queued', conclusion: null });
  await assert.rejects(
    verifyCandidate(sha, 'preflight', f.get, async () => {
      throw new Error('unexpected wait');
    }),
    /Deploy staging against/,
  );
});

void test('waits for all three main workflows and all trusted apps on the candidate', async () => {
  const f = fixture();
  const { runs } = f;
  const late = runs.pop();
  Object.assign(f.ci, { status: 'in_progress', conclusion: null });
  Object.assign(f.checks[1], { status: 'queued', conclusion: null });
  let waits = 0;
  await waitForCandidate(sha, f.get, async () => {
    if (++waits === 1) {
      runs.push(late);
    } else if (waits === 2) {
      Object.assign(f.ci, { status: 'completed', conclusion: 'success' });
    } else if (waits === 3) {
      Object.assign(f.checks[1], { status: 'completed', conclusion: 'success' });
    } else {
      throw new Error('stuck');
    }
  });
  assert.equal(waits, 3);
});

void test('stops automatic promotion on a failed run, failed app, stale SHA or timeout', async () => {
  const f = fixture();
  const noWait = async () => {
    throw new Error('unexpected delay');
  };
  f.ci.conclusion = 'cancelled';
  await assert.rejects(waitForCandidate(sha, f.get, noWait), /cancelled/);
  f.ci.conclusion = 'success';
  f.checks[1].conclusion = 'failure';
  await assert.rejects(waitForCandidate(sha, f.get, noWait), /failure/);
  f.checks[1].conclusion = 'success';
  f.data.set('git/ref/heads/main', { object: { sha: previous } });
  await assert.rejects(waitForCandidate(sha, f.get, noWait), /main advanced/);
  f.data.set('git/ref/heads/main', { object: { sha } });
  f.checks.pop();
  await assert.rejects(
    waitForCandidate(sha, f.get, async () => {}, 1),
    /Timed out/,
  );
});
