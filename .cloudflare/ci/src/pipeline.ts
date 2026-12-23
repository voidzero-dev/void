import type { WorkflowEvent, WorkflowStep } from 'cloudflare:workers';
import type { Options } from './runner.d.ts';

const repository = 'voidzero-dev/void';
type Action = 'opened' | 'synchronize' | 'reopened';
type Delivery = {
  id: string;
  source: { repository: string; branch?: string };
};
export type Payload =
  | { sha: string; cache?: boolean }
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

function target({ payload: event, instanceId }: WorkflowEvent<Payload>) {
  if (!('type' in event)) {
    return { sha: event.sha, cache: event.cache === true, kind: 'manual' };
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

export async function runCI(event: WorkflowEvent<Payload>, step: WorkflowStep, repo: Repository) {
  const run = target(event);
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
      throw new Error(`${name} exited ${result.exitCode}`);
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
${kind === 'push' ? 'git ls-remote --exit-code "$REMOTE" refs/heads/main > ../main' : ''}`,
      env: { REMOTE: `https://github.com/${repository}.git`, SHA: sha },
      outputs: kind === 'push' ? { repo: 'repo', main: 'main' } : { repo: 'repo' },
    });
    const trusted = kind === 'push' && (await checkout.outputs.main.text()).startsWith(sha + '\t');
    const mode = !cache ? 'off' : trusted ? 'read-write' : 'read';
    const source = checkout.outputs.repo;
    const deps = await runner('fetch dependencies', {
      command: fetchDependencies,
      inputs: await Promise.all(
        ['.node-version', 'package.json', 'pnpm-workspace.yaml', 'pnpm-lock.yaml'].map((file) =>
          source.file(file),
        ),
      ),
      env: { CACHE_SCOPE: trusted ? 'main' : 'untrusted' },
      cache: cache ? 'auto' : false,
      outputs: { tools: 'tools', store: 'store' },
    });
    const { tools, store } = deps.outputs;
    const workspace = await runner('install', {
      command: install,
      inputs: [source, tools, store],
      outputs: { repo: 'repo' },
    });

    // Keep the entire workspace, including nested pnpm links and generated files.
    // Only typecheck needs the output of the build. Unit tests use a clean copy.
    const inputs = [workspace.outputs.repo, tools];
    const env = { VP_REMOTE_CACHE: mode };
    const cacheFlag = cache ? '' : '--no-cache ';
    async function build() {
      const built = await runner('build', {
        inputs,
        env,
        // Miniflare downloads Chrome for the image-gen prerender. The managed
        // Node image also needs Chrome's shared libraries.
        command: `${inJob}
vp exec playwright install-deps chromium
run_check vp run ${cache ? '--cache' : '--no-cache'} build:all
run_check vp run ${cacheFlag}build:docs
run_check node test/check-playground-build-artifacts.mjs`,
        outputs: { repo: 'repo' },
      });
      checks.build = 'success';
      checks.typecheck = 'failure';
      await runner('typecheck', {
        inputs: [built.outputs.repo, tools],
        env,
        command: `${inJob}
run_check vp check
run_check vp run ${cacheFlag}check:types`,
      });
      checks.typecheck = 'success';
    }
    async function unit() {
      await runner('unit', {
        inputs,
        env,
        // The server-supervisor tests intentionally orphan child processes.
        // Register tini as their subreaper even when it isn't PID 1.
        command: `${inJob}
apt-get update -qq
apt-get install -y --no-install-recommends tini
run_check vp run ${cacheFlag}build:core
run_check tini -s -- vp test run --project unit --project unit-pglite --project cli-unit`,
      });
      checks.unit = 'success';
    }

    const results = await Promise.allSettled([build(), unit()]);
    for (const result of results) {
      if (result.status === 'rejected') {
        throw result.reason;
      }
    }
    return { sha, mode, dependenciesCached: deps.cached === true, checks };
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
