import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { github, verifyCandidate, verifyLive, waitForCandidate } from './release-gate.ts';
import { publicPackages, releasePolicy } from './release-policy.ts';
import { prepare, available } from './release-prepare.ts';

const git = (...args: Array<string>) => execFileSync('git', args, { encoding: 'utf8' }).trim();

// Propagation continues in a separate read-only job once npm accepts the uploads.
export async function waitForPublication(id: number, get: typeof github = github): Promise<void> {
  const path = 'actions/runs/' + id;
  for (;;) {
    const { jobs } = (await get(path + '/jobs?filter=latest')) as {
      jobs: Array<{ name: string; conclusion: string | null }>;
    };
    const job = jobs.find((entry) => entry.name === 'publish');
    if (job?.conclusion) {
      assert.equal(job.conclusion, 'success', 'Publication ended with ' + job.conclusion);
      return;
    }
    if (!job) {
      const run = (await get(path)) as { status: string; conclusion: string };
      assert(run.status !== 'completed', 'Missing publication job: ' + run.conclusion);
    }
    await delay(5000);
  }
}

async function waitForPush(file: string, sha: string, branch: string): Promise<void> {
  const path =
    'actions/workflows/' +
    file +
    '/runs?event=push&head_sha=' +
    sha +
    '&branch=' +
    encodeURIComponent(branch) +
    '&per_page=1';
  for (let attempt = 0; attempt < 30; attempt++) {
    const { workflow_runs: runs } = (await github(path)) as {
      workflow_runs: Array<{ id: number; html_url: string }>;
    };
    if (runs[0]) {
      console.log(runs[0].html_url);
      if (file === 'publish.yml') {
        return waitForPublication(runs[0].id);
      }
      execFileSync(
        'gh',
        ['run', 'watch', String(runs[0].id), '--exit-status', '--interval', '5', '--compact'],
        { stdio: 'inherit' },
      );
      return;
    }
    await delay(4000);
  }
  throw new Error(
    'No push run found for ' + file + ' at ' + sha + '. Inspect GitHub before retrying.',
  );
}

export async function ship(
  sha: string,
  version: string,
  actions: {
    verify: typeof verifyCandidate;
    git: (...args: Array<string>) => string;
    live: typeof verifyLive;
    wait: typeof waitForPush;
    available: typeof available;
  },
): Promise<void> {
  const tag = 'v' + version;
  const { git, verify, live, wait } = actions;
  assert.match(sha, /^[a-f0-9]{40}$/);
  assert.equal(git('branch', '--show-current'), 'main');
  assert.equal(git('status', '--porcelain'), '');
  assert.equal(git('rev-parse', 'HEAD'), sha);
  assert.equal(git('log', '-1', '--format=%s'), 'Release ' + version + '.');
  assert.equal(git('tag', '--list', tag), '', 'Inspect the existing tag before retrying.');
  const refs = git('ls-remote', 'origin', 'refs/heads/prod', 'refs/tags/' + tag);
  assert(!refs.includes('\trefs/tags/'), 'Release tag already exists');
  const resume = refs === sha + '\trefs/heads/prod';
  await Promise.all([actions.available(version), resume ? undefined : verify(sha, 'ready')]);
  if (!resume) {
    git('push', 'origin', sha + ':refs/heads/prod');
  }
  await wait('platform-deploy.yml', sha, 'prod');
  await Promise.all([verify(sha, 'publish'), live(version)]);
  git('tag', '-a', tag, sha, '-m', 'Release ' + version + '.');
  git('push', 'origin', 'refs/tags/' + tag);
  await wait('publish.yml', sha, tag);
  console.log('Published ' + tag + '. Checking npm propagation separately.');
}

if (process.argv[1] === import.meta.filename) {
  const {
    positionals: [command, arg, ...rest],
    values: { 'dry-run': dryRun, notes },
  } = parseArgs({
    allowPositionals: true,
    options: { 'dry-run': { type: 'boolean' }, notes: { type: 'string' } },
  });
  assert(
    arg &&
      rest.length === 0 &&
      (!dryRun || command === 'prepare') &&
      (!notes || (command !== 'ready' && command !== 'ship')),
    'Expected mock <version> --notes <file>, prepare <version> --notes <file> [--dry-run], ' +
      'run <version> --notes <file>, ready <sha> or ship <sha>',
  );
  if (command === 'prepare' || command === 'mock') {
    await prepare(arg, dryRun ? 'plan' : command, notes);
  } else if (command === 'ready') {
    console.log(await verifyCandidate(arg, 'ready'));
  } else {
    assert(command === 'ship' || command === 'run');
    let sha = arg;
    if (command === 'run') {
      const candidate = await prepare(arg, 'prepare', notes);
      assert(candidate);
      sha = candidate;
      await waitForCandidate(sha);
    }
    const packages = publicPackages();
    const version = packages.find((pkg) => pkg.name === 'void')?.version;
    assert(version);
    releasePolicy('v' + version, packages);
    if (command === 'run') {
      assert.equal(version, arg);
    }
    await ship(sha, version, {
      git,
      verify: verifyCandidate,
      live: verifyLive,
      wait: waitForPush,
      available,
    });
  }
}
