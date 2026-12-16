import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { deployedRuntime } from './production-baseline.ts';
import { publicPackages, releasePolicy } from './release-policy.ts';

const repository = 'voidzero-dev/void';
type ReadApi = (path: string) => Promise<unknown>;
type Run = {
  id: number;
  path: string;
  head_sha: string;
  head_branch: string;
  event: string;
  head_repository: { full_name: string };
  conclusion: string;
  status: string;
};
type Check = { name: string; app: { id: number }; status: string; conclusion: string | null };
const requiredApps = [
  ['Void Build', 3_113_472],
  ['Socket Security: Project Report', 156_372],
  ['Workers Builds: void-cloud', 85_455],
] as const;
type Artifact = {
  id: number;
  expired: boolean;
  name: string;
  workflow_run: { id: number; head_sha: string };
};

export async function github(path: string): Promise<unknown> {
  const endpoint = 'repos/' + repository + '/' + path;
  if (process.env.GITHUB_ACTIONS === 'true') {
    const token = process.env.GH_TOKEN;
    assert(token, 'Missing workflow read token');
    const response = await fetch('https://api.github.com/' + endpoint, {
      headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json' },
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
    });
    assert(response.ok, 'GitHub request failed (' + response.status + ') for ' + path);
    return response.json();
  }
  const { stdout } = await promisify(execFile)('gh', ['api', endpoint], {
    encoding: 'utf8',
    timeout: 30_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  return JSON.parse(stdout) as unknown;
}

// Select the newest attempt, including failed or running attempts. Never accept
// a check by display name alone, a pull-request run or a reusable caller on a tag.
export async function successfulPush(
  get: ReadApi,
  file: string,
  sha: string,
  branch = 'main',
): Promise<{ id: number; jobs: Set<string> }> {
  const runs = (await get(
    'actions/workflows/' +
      file +
      '/runs?event=push&branch=' +
      branch +
      '&head_sha=' +
      sha +
      '&per_page=1',
  )) as { workflow_runs: Array<Run> };
  const run = runs.workflow_runs[0];
  assert(
    run &&
      run.path === '.github/workflows/' + file &&
      run.head_sha === sha &&
      run.head_branch === branch &&
      run.event === 'push' &&
      run.head_repository.full_name === repository &&
      run.status === 'completed' &&
      run.conclusion === 'success',
    file + ' needs a successful ' + branch + ' push for ' + sha,
  );
  const { jobs } = (await get('actions/runs/' + run.id + '/jobs?filter=latest&per_page=100')) as {
    jobs: Array<{ name: string; conclusion: string }>;
  };
  return {
    id: run.id,
    jobs: new Set(jobs.filter((j) => j.conclusion === 'success').map((j) => j.name)),
  };
}

function requireJobs(jobs: Set<string>, names: Array<string>): void {
  for (const name of names) {
    assert(jobs.has(name), 'Missing successful job: ' + name);
  }
}

async function appChecks(sha: string, get: ReadApi) {
  const { check_runs: checks } = (await get(
    'commits/' + sha + '/check-runs?filter=latest&per_page=100',
  )) as { check_runs: Array<Check> };
  return requiredApps.map(([name, id]) => checks.find((c) => c.name === name && c.app.id === id));
}

// Poll the overview while work is in flight. ship() still runs the full
// verification, including job names, baseline and archive identity, before pushing.
export async function waitForCandidate(
  sha: string,
  get: ReadApi = github,
  wait: (ms: number) => Promise<void> = delay,
  attempts = 360,
): Promise<void> {
  assert.match(sha, /^[a-f0-9]{40}$/);
  let last = '';
  for (let attempt = 0; attempt < attempts; attempt++) {
    const [head, runs, checks] = await Promise.all([
      get('git/ref/heads/main') as Promise<{ object: { sha: string } }>,
      get('actions/runs?event=push&branch=main&head_sha=' + sha + '&per_page=100') as Promise<{
        workflow_runs: Array<Run>;
      }>,
      appChecks(sha, get),
    ]);
    assert.equal(head.object.sha, sha, 'main advanced. Prepare its new head.');
    const pending: Array<string> = [];
    const track = (name: string, result?: string | null) => {
      if (!result) {
        pending.push(name);
      } else {
        assert.equal(result, 'success', name + ' ended with ' + result);
      }
    };
    for (const file of ['ci.yml', 'platform-deploy-staging.yml', 'prepublish-test.yml']) {
      const run = runs.workflow_runs.find(
        (r) =>
          r.path === '.github/workflows/' + file &&
          r.head_sha === sha &&
          r.head_branch === 'main' &&
          r.event === 'push',
      );
      track(file, run?.conclusion);
    }
    requiredApps.forEach(([name], i) => track(name, checks[i]?.conclusion));
    if (!pending.length) {
      return;
    }
    const next = pending.join(', ');
    if (next !== last) {
      console.log('Waiting for ' + next);
    }
    last = next;
    await wait(5000);
  }
  throw new Error('Timed out waiting for ' + last + ' on ' + sha);
}

export async function verifyCandidate(
  sha: string,
  mode: 'ready' | 'preflight' | 'promote' | 'publish',
  get: ReadApi = github,
  wait: (ms: number) => Promise<void> = delay,
): Promise<{ artifact: number; digest: string; run: number }> {
  assert.match(sha, /^[a-f0-9]{40}$/);
  // Pushing prod can start another Workers Build for the already verified SHA.
  // Preflight only schedules the local build. Promotion must see a green check
  // before reading the final deployment baseline and applying migrations.
  for (let attempt = 0; ; attempt++) {
    const [build, socket, workers] = await appChecks(sha, get);
    assert(build?.conclusion === 'success', 'Waiting for Void Build');
    assert(socket?.conclusion === 'success', 'Waiting for Socket Security: Project Report');
    if (workers?.conclusion === 'success') {
      break;
    }
    assert(
      mode !== 'ready' &&
        workers?.conclusion === null &&
        (workers.status === 'queued' || workers.status === 'in_progress') &&
        attempt < 36,
      'Workers Builds: void-cloud ' + (workers?.conclusion ?? workers?.status ?? 'missing'),
    );
    if (mode === 'preflight') {
      break;
    }
    await wait(5000);
  }
  const [ci, stage, packed, live, production] = await Promise.all([
    successfulPush(get, 'ci.yml', sha),
    successfulPush(get, 'platform-deploy-staging.yml', sha),
    successfulPush(get, 'prepublish-test.yml', sha),
    deployedRuntime('Prod', get),
    mode === 'publish' ? successfulPush(get, 'platform-deploy.yml', sha, 'prod') : undefined,
  ]);
  requireJobs(ci.jobs, [
    'done',
    'live-e2e',
    'build and typecheck (windows-latest)',
    'build and typecheck (ubuntu-latest)',
  ]);
  for (const [os, units, count] of [
    ['windows-latest', ['unit 1/3', 'unit 2/3', 'unit 3/3'], 14],
    ['ubuntu-latest', ['unit'], 2],
  ] as const) {
    const shards = [...units, ...Array.from({ length: count }, (_, i) => i + 1 + '/' + count)];
    requireJobs(
      ci.jobs,
      shards.map((shard) => 'test (' + os + ', ' + shard + ')'),
    );
  }
  requireJobs(stage.jobs, [
    'ci / production-baseline',
    ...[1, 2, 3, 4, 5, 6].map((i) => 'ci / schema-compat (' + i + '/6)'),
    'ci / postgres-concurrency',
    'ci / lint-build-check',
    'ci / test (platform-unit)',
    'rollout / smoke-test / smoke-test',
  ]);
  requireJobs(
    stage.jobs,
    [1, 2, 3].map((i) => 'ci / test (platform-api-integration, ' + i + '/3)'),
  );
  for (const os of ['ubuntu-latest', 'macos-latest']) {
    for (const pm of os === 'macos-latest' ? ['npm+pnpm'] : ['npm', 'pnpm']) {
      requireJobs(
        packed.jobs,
        ['react', 'vue', 'svelte', 'solid', 'vite-plus'].map(
          (target) => 'Packed (' + os + ', ' + pm + ', ' + target + ')',
        ),
      );
    }
  }
  const marker = [...packed.jobs].find((name) => /^Verified packages [1-9]\d*$/.test(name));
  assert(marker, 'Missing verified package artifact');
  const artifact = Number(marker.split(' ').at(-1));
  const record = (await get('actions/artifacts/' + artifact)) as Artifact;
  const digest = /^packages-[1-9]\d*-([0-9a-f]{64})$/.exec(record.name)?.[1];
  assert(
    digest &&
      record.id === artifact &&
      record.expired === false &&
      record.workflow_run.id === packed.id &&
      record.workflow_run.head_sha === sha,
    'Expired or foreign package artifact',
  );
  const ref = async (branch: string) =>
    ((await get('git/ref/heads/' + branch)) as { object: { sha: string } }).object.sha;
  if (mode !== 'publish') {
    assert.equal(await ref('main'), sha, 'main advanced. Prepare its new head.');
    requireJobs(stage.jobs, ['rollout / Deploy staging against ' + live]);
  }
  if (mode !== 'ready') {
    assert.equal(await ref('prod'), sha, 'prod moved');
  }
  if (mode === 'publish') {
    assert.equal(live, sha, 'The last successful production deployment differs');
    assert(production);
    requireJobs(production.jobs, ['Promote packages ' + artifact]);
  }
  return { artifact, digest, run: packed.id };
}

export async function verifyLive(version: string, request: typeof fetch = fetch): Promise<void> {
  const response = await request('https://api.void.cloud/.well-known/void-platform', {
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
    cache: 'no-store',
  });
  assert(response.ok, 'Production discovery failed');
  assert.equal(
    ((await response.json()) as { platformVersion: string }).platformVersion,
    version,
    'Production platform version differs',
  );
}

if (process.argv[1] === import.meta.filename) {
  const mode = process.argv[2];
  assert(mode === 'preflight' || mode === 'promote' || mode === 'publish');
  const sha = process.env.GITHUB_SHA;
  assert(sha && process.env.GITHUB_REPOSITORY === repository);
  const packages = publicPackages();
  const version = packages.find((pkg) => pkg.name === 'void')?.version;
  assert(version && process.env.GITHUB_OUTPUT);
  const candidate =
    execFileSync('git', ['log', '-1', '--format=%s'], { encoding: 'utf8' }).trim() ===
    'Release ' + version + '.';
  if (mode === 'preflight' || mode === 'promote') {
    assert.equal(process.env.GITHUB_REF, 'refs/heads/prod');
  }
  if (mode === 'publish') {
    assert.equal(process.env.GITHUB_REF_TYPE, 'tag');
    assert(candidate, 'Not a release commit');
    releasePolicy(process.env.GITHUB_REF_NAME ?? '', packages);
  }
  if (candidate) {
    releasePolicy('v' + version, packages);
    const result = await verifyCandidate(sha, mode);
    if (mode === 'publish') {
      await verifyLive(version);
    }
    for (const [key, value] of Object.entries(result)) {
      appendFileSync(process.env.GITHUB_OUTPUT, key + '=' + value + '\n');
    }
  }
}
