// Waits until no "Deploy Platform Staging" run is queued or running. The security smoke
// runs one long scan on staging: a platform deploy in the middle replaces the scanner's
// API under it. The kitchen-sink deploy at the end of each staging run is also scanned when
// staging's policy is already Public or All, or kitchen-sink has the rule always, and that
// scan takes the only slot for the scan model.
import { setTimeout as delay } from 'node:timers/promises';

const WORKFLOW = 'platform-deploy-staging.yml';
const POLL_MS = 30_000;
const LIMIT_MS = 60 * 60_000;

const repository = process.env.GITHUB_REPOSITORY ?? '';
const token = process.env.GITHUB_TOKEN;
const [owner, repo, ...rest] = repository.split('/');
if (!owner || !repo || rest.length > 0 || !token) {
  console.error('Set GITHUB_REPOSITORY (owner/name) and GITHUB_TOKEN with actions: read.');
  process.exit(1);
}

async function activeRuns(): Promise<Array<{ id: number; status: string; sha: string }>> {
  const response = await fetch(
    `https://api.github.com/repos/${owner}/${repo}/actions/workflows/${WORKFLOW}/runs?per_page=30`,
    {
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'X-GitHub-Api-Version': '2026-03-10',
      },
      redirect: 'error',
      signal: AbortSignal.timeout(60_000),
    },
  );
  if (!response.ok) {
    throw new Error(`Reading ${WORKFLOW} runs failed (HTTP ${response.status}).`);
  }
  const body = (await response.json()) as {
    workflow_runs?: Array<{ id: number; status: string; head_sha: string }>;
  };
  if (!Array.isArray(body.workflow_runs)) {
    throw new Error(`Reading ${WORKFLOW} runs returned no run list.`);
  }
  return body.workflow_runs
    .filter((run) => run.status !== 'completed')
    .map((run) => ({ id: run.id, status: run.status, sha: run.head_sha.slice(0, 9) }));
}

const deadline = Date.now() + LIMIT_MS;
for (;;) {
  const runs = await activeRuns();
  if (runs.length === 0) {
    console.log('No staging deploy is running.');
    break;
  }
  const list = runs.map((run) => `${run.id} (${run.sha}, ${run.status})`).join(', ');
  if (Date.now() >= deadline) {
    console.error(`::error::Staging deploys still running after 60 minutes: ${list}.`);
    process.exit(1);
  }
  console.log(`Waiting for staging deploys to finish: ${list}.`);
  await delay(POLL_MS);
}
