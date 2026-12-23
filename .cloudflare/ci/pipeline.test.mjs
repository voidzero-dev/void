import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path/posix';
import { test } from 'node:test';
import { registration } from './registration.mjs';
import { runCI } from './src/pipeline.ts';

const sha = 'a'.repeat(40);
const repository = 'voidzero-dev/void';
const id = '1c2a45cc-0d36-40fa-9a8e-6fd465512cac';
const push = {
  id,
  source: { repository, branch: 'main' },
  type: 'github.repo.push',
  payload: { ref: 'refs/heads/main', after: sha, deleted: false },
};

function pr(action = 'opened', fork = repository) {
  return {
    id,
    source: { repository },
    type: `github.repo.pull_request.${action}`,
    payload: { action, pull_request: { head: { sha, repo: fork && { full_name: fork } } } },
  };
}

function harness({ tip = sha, fail, timeout, replaySha, cached = false } = {}) {
  const steps = {};
  const checks = {};
  let disposed = false;
  const binding = {
    async checkout(options) {
      assert.deepEqual(options, { sha });
      return {
        [Symbol.dispose]() {
          disposed = true;
        },
        checks: {
          async write(name, update) {
            assert.equal(update.status, 'completed');
            checks[name] = update.conclusion;
          },
        },
      };
    },
  };
  const step = {
    async do(_, callback) {
      await callback();
    },
    async runner(name, config, options) {
      assert.equal(config.retries.limit, 0);
      assert.equal(options.image, 'workflows/node');
      assert.equal('VP_REMOTE_CACHE_URL' in options.env, false);
      steps[name] = options;
      if (name === timeout) {
        throw new Error('timed out');
      }
      if (name === 'build') {
        await Promise.resolve();
        assert.ok(steps.unit, 'unit started before build finished');
      }
      const failed = name === fail || (name === 'build' && fail === 'typecheck');
      const outputs = Object.fromEntries(
        Object.entries(options.outputs ?? {}).map(([key, path]) => [
          key,
          {
            name,
            path,
            file: async (file) => ({ path: path + '/' + file }),
            text: async () => tip + '\trefs/heads/main\n',
          },
        ]),
      );
      if (name === 'build' && fail === 'build') {
        outputs.built = null;
      }
      return {
        exitCode: failed ? 1 : 0,
        outputs,
        cached: cached && !!options.cache,
        logs: {
          data:
            name === 'unit'
              ? 'VP_STATS: vp run: 0/8 cache hit (0%), 9/9 successful.'
              : 'VP_STATS: vp run: 14/48 cache hit (29%, 14 remote), 49/49 successful.',
        },
      };
    },
  };
  return {
    steps,
    checks,
    disposed: () => disposed,
    run: (payload, instanceId = id) => runCI({ instanceId, payload }, step, binding, replaySha),
  };
}

await test('manual runs default to cached reads, with an explicit uncached baseline', async () => {
  const ci = harness();
  const result = await ci.run({ sha, cache: false }, 'cf_manual');
  assert.equal(result.mode, 'off');
  assert.equal(ci.steps['fetch dependencies'].cache, false);
  assert.equal(ci.steps.install.cache, false);
  assert.equal(ci.steps.build.env.VP_REMOTE_CACHE, 'off');
  assert.deepEqual(ci.checks, {});
  assert.equal((await ci.run({ sha }, 'cf_manual')).mode, 'read');
  assert.equal(ci.steps['fetch dependencies'].cache, 'auto');
  assert.equal(ci.steps.install.cache, true);
  await assert.rejects(ci.run(push, 'cf_manual'), /manual run/);
});

await test('only an explicitly approved main replay can seed a manual benchmark', async () => {
  const request = { sha, replayMain: true };
  await assert.rejects(harness().run(request, 'cf_manual'), /replay/i);
  const ci = harness({ replaySha: sha, cached: true });
  await assert.rejects(ci.run({ ...request, sha: 'b'.repeat(40) }, 'cf_manual'), /replay/i);
  assert.equal((await ci.run(request, 'cf_manual')).mode, 'read-write');
  assert.deepEqual(ci.checks, {});
  const warm = await ci.run({ sha }, 'cf_manual');
  assert.equal(warm.mode, 'read');
  assert.equal(warm.installCached, true);
  assert.equal(warm.dependenciesCached, true);
  assert.deepEqual(warm.tasks, {
    build: { hits: 14, eligible: 48, remote: 14 },
    core: { hits: 0, eligible: 8, remote: 0 },
  });
  assert.equal(ci.steps.build.cache, undefined);
  assert.equal(ci.steps.unit.cache, undefined);
  assert.equal((await ci.run(pr())).mode, 'read');
});

await test('main uploads only for the current tip and runs both checks in one runner', async () => {
  const ci = harness();
  await ci.run(push);
  assert.equal(ci.steps.checkout.env.SHA, sha);
  assert.equal(ci.steps['fetch dependencies'].cache, 'auto');
  assert.equal(ci.steps.unit.inputs[0].name, 'install');
  assert.equal(ci.steps.build.inputs[0].name, 'install');
  assert.equal(ci.steps.typecheck, undefined);
  assert.equal(ci.steps.build.outputs.repo, undefined);
  assert.equal(ci.checks['Cloudflare CI / typecheck'], 'success');
  for (const name of ['build', 'unit']) {
    assert.equal(ci.steps[name].env.VP_REMOTE_CACHE, 'read-write');
    assert.equal(ci.checks['Cloudflare CI / ' + name], 'success');
  }
  assert.ok(ci.disposed());
  assert.equal((await harness({ tip: 'b'.repeat(40) }).run(push)).mode, 'read');
});

await test('registration targets the fixed repository and all three PR actions run read-only', async () => {
  assert.equal(registration.workflow.type, 'ci');
  assert.equal(registration.workflow.script_name, 'ci-void');
  assert.equal(registration.grant.script_name, 'ci-void');
  for (const { targets } of registration.triggers) {
    assert.deepEqual(targets, [
      { type: 'workflow', script_name: 'ci-void', workflow_name: 'void-ci-pilot' },
    ]);
  }
  assert.deepEqual(registration.grant.scopes, ['checks:write', 'webhooks:read']);
  assert.equal(registration.grant.repository, repository);
  const [main, ...prs] = registration.triggers;
  assert.deepEqual(main.filter, { repository, branch: 'main' });
  assert.equal(main.type, push.type);
  assert.deepEqual(
    prs.map((t) => t.type),
    ['opened', 'synchronize', 'reopened'].map((action) => pr(action).type),
  );
  for (const event of prs) {
    const ci = harness();
    const result = await ci.run(pr(event.type.split('.').at(-1)));
    assert.equal(result.mode, 'read');
    assert.equal(ci.steps.checkout.env.SHA, sha);
    assert.equal(ci.steps.build.env.VP_REMOTE_CACHE, 'read');
  }
});

await test('forks, missing heads, other events, deletions and invalid SHAs start no runners', async () => {
  const ci = harness();
  for (const event of [
    pr('opened', 'someone/void'),
    pr('opened', null),
    pr('closed'),
    { ...push, source: { repository, branch: 'feature' } },
    { ...push, source: { repository: 'another/repo', branch: 'main' } },
    { ...push, payload: { ...push.payload, after: '0'.repeat(40) } },
  ]) {
    assert.deepEqual(await ci.run(event), { skipped: true });
  }
  await assert.rejects(ci.run({ sha: 'main' }), /full commit SHA/);
  assert.deepEqual(ci.steps, {});
  assert.deepEqual(ci.checks, {});
});

await test('a failing unit check fails the run after reporting the independent results', async () => {
  const ci = harness({ fail: 'unit' });
  await assert.rejects(ci.run(pr()), /unit exited 1/);
  assert.deepEqual(ci.checks, {
    'Cloudflare CI / build': 'success',
    'Cloudflare CI / typecheck': 'success',
    'Cloudflare CI / unit': 'failure',
  });
});

await test('a build timeout skips typecheck, while unit finishes', async () => {
  const ci = harness({ timeout: 'build' });
  await assert.rejects(ci.run(pr()), /timed out/);
  assert.equal(ci.steps.typecheck, undefined);
  assert.equal(ci.checks['Cloudflare CI / typecheck'], 'skipped');
  assert.equal(ci.checks['Cloudflare CI / unit'], 'success');
});

await test('a combined runner still attributes failures to the correct check', async () => {
  for (const fail of ['install', 'build', 'typecheck']) {
    const ci = harness({ fail });
    await assert.rejects(ci.run(pr()), /exited 1/);
    assert.equal(ci.checks['Cloudflare CI / build'], fail === 'typecheck' ? 'success' : 'failure');
    assert.equal(
      ci.checks['Cloudflare CI / typecheck'],
      fail === 'typecheck' ? 'failure' : 'skipped',
    );
  }
});

// Exercise the actual runner shell, without installing packages on the host.
await test(
  'Linux jobs prepare Chromium and reap orphan processes before running checks',
  {
    skip: process.platform === 'win32',
  },
  async (t) => {
    const cwd = mkdtempSync(join(tmpdir(), 'void-ci-runner-'));
    t.after(() => {
      rmSync(cwd, { recursive: true, force: true });
    });
    const bin = join(cwd, 'tools/node_modules/.bin');
    mkdirSync(bin, { recursive: true });
    mkdirSync(join(cwd, 'repo'));
    mkdirSync(join(cwd, 'git'));
    const stub = (name, script) => {
      writeFileSync(join(bin, name), '#!/bin/sh\nset -eu\n' + script, { mode: 0o755 });
    };
    stub('apt-get', 'case "$*" in *install*tini*) touch ../has-tini;; esac');
    stub(
      'tini',
      `
test -f ../has-tini && test "$1" = -s && test "$2" = -- || exit 2
shift 2
REAPER=1 exec "$@"`,
    );
    stub(
      'vp',
      `
case "$*" in
  "exec playwright install-deps chromium") touch ../browser-libs;;
  *build:all)
    test -f ../browser-libs && test -d .git || exit 3
    touch generated
    echo 'vp run: 14/48 cache hit (29%, 14 remote), 49/49 successful.';;
  check) test -f generated || exit 4; touch checked;;
  *check:types) test -f checked && test -f ../built || exit 5; touch types-passed;;
  "test run --project unit --project unit-pglite --project cli-unit")
    test "$REAPER" = 1
    echo "FAIL supervisor.test.ts" >&2
    printf '%1500s\\n' 'stack trace' >&2
    exit 7;;
esac`,
    );
    stub('node', 'test "$1" = test/check-playground-build-artifacts.mjs');

    const ci = harness();
    await ci.run(push);
    const run = (job) => {
      const { status, stdout, stderr } = spawnSync('/bin/sh', ['-c', job.command], {
        cwd,
        env: { ...job.env, PATH: '/usr/bin:/bin' },
        encoding: 'utf8',
      });
      return { status, stdout, stderr };
    };
    const build = run(ci.steps.build);
    assert.equal(build.status, 0, build.stderr);
    assert.ok(existsSync(join(cwd, 'repo/types-passed')));
    assert.match(build.stdout, /VP_STATS: vp run: 14\/48 cache hit/);
    mkdirSync(join(cwd, 'git'));
    rmSync(join(cwd, 'repo/.git'), { recursive: true });
    const unit = run(ci.steps.unit);
    assert.equal(unit.status, 7, unit.stderr);
    assert.match((unit.stdout + unit.stderr).slice(-900), /FAIL supervisor.test.ts/);
  },
);
