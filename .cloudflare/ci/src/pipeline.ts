import type { WorkflowEvent, WorkflowStep } from 'cloudflare:workers';
import type { Options } from './runner.d.ts';

const repository = 'voidzero-dev/void';
type Action = 'opened' | 'synchronize' | 'reopened';
type Delivery = {
  id: string;
  source: { repository: string; branch?: string };
};
export type Payload =
  | { sha: string; cache?: boolean; replayMain?: boolean }
  | (Delivery & {
      type: 'github.repo.push';
      payload: { ref: string; after: string; deleted: boolean };
    })
  | (Delivery & {
      type: `github.repo.pull_request.${Action}`;
      payload: {
        action: Action;
        pull_request: { head: { sha: string; repo: { full_name: string } | null } };
      };
    });

type Conclusion = 'success' | 'failure' | 'skipped';
export interface Repository {
  checkout(options: { sha: string }): Promise<
    Disposable & {
      checks: {
        write(
          name: string,
          update: {
            status: 'completed';
            conclusion: Conclusion;
            title: string;
            summary: string;
          },
        ): Promise<unknown>;
      };
    }
  >;
}

function target({ payload: event, instanceId }: WorkflowEvent<Payload>, mainReplaySha?: string) {
  if (!('type' in event)) {
    // Only the deployer can pin an approved historical main push for a cache seed.
    const replay = event.replayMain === true;
    if (replay && (!mainReplaySha || event.sha !== mainReplaySha || event.cache === false)) {
      throw new Error('No main replay authorized for this SHA');
    }
    return { sha: event.sha, cache: event.cache !== false, kind: 'manual', replay };
  }
  // API callers can supply arbitrary JSON. Restrict API access as well as checking
  // the delivery ID. Only an independently verified main tip can upload results.
  if (instanceId.startsWith('cf_') || event.id !== instanceId) {
    throw new Error('Use { "sha": "..." } for a manual run');
  }
  if (event.source.repository !== repository) {
    return;
  }
  if (event.type === 'github.repo.push') {
    const { ref, after, deleted } = event.payload;
    if (
      event.source.branch !== 'main' ||
      ref !== 'refs/heads/main' ||
      deleted ||
      /^0{40}$/.test(after)
    ) {
      return;
    }
    return { sha: after, cache: true, kind: 'push' };
  }
  const { action, pull_request } = event.payload;
  if (
    !['opened', 'synchronize', 'reopened'].includes(action) ||
    event.type !== `github.repo.pull_request.${action}` ||
    pull_request.head.repo?.full_name !== repository
  ) {
    return;
  }
  return { sha: pull_request.head.sha, cache: true, kind: 'pr' };
}

// pnpm's offline policy check needs registry metadata as well as package files.
const pnpmCache = 'export PNPM_CONFIG_CACHE_DIR="$PWD/../store/metadata"';

// Install tools outside the checkout. Read the lockfile explicitly so the auto
// cache tracks it even when the native package manager bypasses libc.
const fetchDependencies = `
set -eu
cat repo/pnpm-lock.yaml repo/pnpm-workspace.yaml >/dev/null
node_version=$(grep -Ex '[0-9]+[.][0-9]+[.][0-9]+' repo/.node-version)
manager=$(jq -er .packageManager repo/package.json | grep -Ex 'pnpm@[0-9]+[.][0-9]+[.][0-9]+')
npm install --prefix tools --no-package-lock --no-audit --no-fund "node@$node_version" "$manager"
export PATH="$PWD/tools/node_modules/.bin:$PATH"
test "$(node -p process.versions.node)" = "$node_version"
test "pnpm@$(pnpm --version)" = "$manager"
cd repo
${pnpmCache}
pnpm fetch --store-dir "$PWD/../store"
`;

const inRepo = `
set -eu
export PATH="$PWD/tools/node_modules/.bin:$PWD/repo/node_modules/.bin:$PATH"
cd repo
`;

// Runner errors keep only the last ~900 characters. Repeat the diagnostic
// lines after long stack traces, preserving the original exit code.
const inJob = `${inRepo}
mv ../git .git
export DEBIAN_FRONTEND=noninteractive
run_check() {
  log=$(mktemp)
  code=0
  "$@" >"$log" 2>&1 || code=$?
  cat "$log"
  if [ "$code" -ne 0 ]; then
    grep -iE 'FAIL |error:|failed to |prerender .*failed|not found|cannot ' "$log" | cut -c1-260 | tail -c 850
    exit "$code"
  fi
}
`;

// The root prepare hook otherwise builds core before the explicit CI builds.
// Scope the existing CI switch to installation only.
const install = `${inRepo}
${pnpmCache}
GITHUB_ACTIONS=true pnpm install --offline --frozen-lockfile --store-dir "$PWD/../store"
test "$(node -p "require('./node_modules/vite-plus/package.json').version")" = "$(awk '$1 == "vite-plus:" {print $2}' pnpm-workspace.yaml)"
vp --version
`;

// Only retain the numeric Vite+ summary, never arbitrary runner logs.
function cacheStats(log: string) {
  const match = /VP_STATS:.*?(\d+)\/(\d+) cache hit \(\d+%(?:, (\d+) remote)?\)/.exec(log);
  return match
    ? { hits: Number(match[1]), eligible: Number(match[2]), remote: Number(match[3] ?? 0) }
    : null;
}

export async function runCI(
  event: WorkflowEvent<Payload>,
  step: WorkflowStep,
  repo: Repository,
  mainReplaySha?: string,
) {
  const run = target(event, mainReplaySha);
  if (!run) {
    return { skipped: true };
  }
  const { sha, kind, cache } = run;
  if (typeof sha !== 'string' || !/^[a-f0-9]{40}$/.test(sha) || /^0{40}$/.test(sha)) {
    throw new Error('Expected a full commit SHA');
  }

  async function runner(name: string, options: Options) {
    const result = await step.runner(
      name,
      {
        retries: { limit: 0, delay: '1 second' },
        timeout: '30 minutes',
      },
      {
        image: 'workflows/node',
        instanceSize: 'standard-4',
        ...options,
        env: { CI: 'true', ...options.env },
      },
    );
    if (result.exitCode !== 0) {
      // The combined command only creates this marker after artifact validation.
      const typecheck = name === 'build' && result.outputs.built;
      if (typecheck) {
        checks.build = 'success';
        checks.typecheck = 'failure';
      }
      throw new Error(
        `${typecheck ? 'typecheck' : name} exited ${result.exitCode}\n${result.logs.data.slice(-850)}`,
      );
    }
    return result;
  }

  const checks: Record<string, Conclusion> = {
    build: 'failure',
    typecheck: 'skipped',
    unit: 'failure',
  };
  try {
    // Public read, no authenticated remote or credentials in the snapshot.
    const checkout = await runner('checkout', {
      command: `set -eu
git init -q repo
cd repo
git fetch -q --no-tags --depth=1 "$REMOTE" "$SHA"
git checkout -q --detach FETCH_HEAD
test "$(git rev-parse HEAD)" = "$SHA"
mv .git ../git
${kind === 'push' ? 'git ls-remote --exit-code "$REMOTE" refs/heads/main > ../main' : ''}`,
      env: { REMOTE: `https://github.com/${repository}.git`, SHA: sha },
      outputs: { repo: 'repo', git: 'git', ...(kind === 'push' ? { main: 'main' } : {}) },
    });
    const trusted = kind === 'push' && (await checkout.outputs.main.text()).startsWith(sha + '\t');
    const mode = !cache ? 'off' : trusted || run.replay ? 'read-write' : 'read';
    const scope = { CACHE_SCOPE: trusted ? 'main' : kind === 'manual' ? 'manual' : 'pr' };
    const source = checkout.outputs.repo;
    const deps = await runner('fetch dependencies', {
      command: fetchDependencies,
      inputs: await Promise.all(
        ['.node-version', 'package.json', 'pnpm-workspace.yaml', 'pnpm-lock.yaml'].map((file) =>
          source.file(file),
        ),
      ),
      env: scope,
      cache: cache ? 'auto' : false,
      outputs: { tools: 'tools', store: 'store' },
    });
    const { tools, store } = deps.outputs;
    const workspace = await runner('install', {
      command: install,
      // The output contains source. Reuse it only for identical input trees.
      cache,
      env: scope,
      inputs: [source, tools, store],
      outputs: { repo: 'repo' },
    });

    // Git's index and reflogs change on every fetch. Restore them after install
    // so both jobs get the exact revision without invalidating the install cache.
    const inputs = [workspace.outputs.repo, tools, checkout.outputs.git];
    const env = { VP_REMOTE_CACHE: mode };
    const buildFlag = cache ? '--cache' : '--no-cache';
    const cacheFlag = cache ? '' : '--no-cache ';
    const tasks = { build: null, core: null } as Record<
      'build' | 'core',
      ReturnType<typeof cacheStats>
    >;
    async function build() {
      const built = await runner('build', {
        inputs,
        env,
        // Miniflare downloads Chrome for the image-gen prerender. The managed
        // Node image also needs Chrome's shared libraries.
        command: `${inJob}
vp exec playwright install-deps chromium
run_check vp run ${buildFlag} build:all
summary=$(grep 'vp run:' "$log" | tail -1)
run_check vp run ${cacheFlag}build:docs
run_check node test/check-playground-build-artifacts.mjs
echo ok > ../built
run_check vp check
run_check vp run ${cacheFlag}check:types
echo "VP_STATS: $summary"`,
        allowFailure: true,
        outputs: { built: 'built' },
      });
      tasks.build = cacheStats(built.logs.data);
      checks.build = 'success';
      checks.typecheck = 'success';
    }
    async function unit() {
      const tested = await runner('unit', {
        inputs,
        env,
        // The server-supervisor tests intentionally orphan child processes.
        // Register tini as their subreaper even when it isn't PID 1.
        command: `${inJob}
apt-get update -qq
apt-get install -y --no-install-recommends tini
run_check vp run ${buildFlag} build:core
summary=$(grep 'vp run:' "$log" | tail -1)
run_check tini -s -- vp test run --project unit --project unit-pglite --project cli-unit
echo "VP_STATS: $summary"`,
      });
      tasks.core = cacheStats(tested.logs.data);
      checks.unit = 'success';
    }

    const results = await Promise.allSettled([build(), unit()]);
    for (const result of results) {
      if (result.status === 'rejected') {
        throw result.reason;
      }
    }
    return {
      sha,
      mode,
      dependenciesCached: deps.cached === true,
      installCached: workspace.cached === true,
      tasks,
      checks,
    };
  } finally {
    if (kind !== 'manual') {
      await step.do('report checks', async () => {
        using commit = await repo.checkout({ sha });
        for (const [name, conclusion] of Object.entries(checks)) {
          await commit.checks.write(`Cloudflare CI / ${name}`, {
            status: 'completed',
            conclusion,
            title: `${name} · ${conclusion}`,
            summary: `Workflow instance \`${event.instanceId}\` · commit \`${sha}\``,
          });
        }
      });
    }
  }
}
