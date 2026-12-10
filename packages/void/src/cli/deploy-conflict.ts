import { setTimeout as sleep } from 'node:timers/promises';
import type { SpinnerResult } from '@voidzero-dev/vite-plus-prompts';
import type { DeployConflictError, DeploymentResponse, PlatformClient } from './client.ts';
import { DeployEventError } from './deploy-helpers.ts';
import { isCancel, log, select } from './interactive-prompts.ts';
import type { CliLogger } from './log-file.ts';

/**
 * How often to check whether the deployment in the way has finished. A guess:
 * deploys take minutes, so waiting up to this long after it ends costs little,
 * and it keeps the wait to a few light list requests a minute.
 */
export const CONFLICT_POLL_INTERVAL_MS = 5000;

/** Deployment statuses after which a project accepts a new deploy. */
const FINISHED_STATUSES = new Set(['live', 'failed', 'canceled']);

/** What a running deployment is doing, by its status. */
const STATUS_ACTIVITIES = new Map([
  ['pending', 'queued'],
  ['uploading', 'uploading'],
  ['migrating', 'running migrations'],
  ['prerendering', 'prerendering pages'],
  ['cutover', 'switching traffic'],
  ['compensating', 'undoing a failed deploy'],
  ['canceling', 'canceling'],
]);

export type ConflictChoice = 'wait' | 'cancel';

function formatAge(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) {
    return `${Math.max(1, Math.round(ms / 1000))}s`;
  }
  if (minutes < 60) {
    return `${minutes} min`;
  }
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

/** One line about the deployment in the way, e.g. `dpl_1 (abc1234), uploading, started 3 min ago`. */
export function describeRunningDeployment(
  deploymentId: string,
  deployment: DeploymentResponse | undefined,
  now: number = Date.now(),
): string {
  if (!deployment) {
    // A rollback holds the project under an operation id that is not a deployment.
    return `Another deploy or rollback of this project is running (${deploymentId}).`;
  }
  const parts = [
    deployment.commit ? `${deployment.id} (${deployment.commit.slice(0, 7)})` : deployment.id,
  ];
  parts.push(STATUS_ACTIVITIES.get(deployment.status) ?? deployment.status);
  const startedAt = Date.parse(deployment.created_at);
  if (Number.isFinite(startedAt)) {
    parts.push(`started ${formatAge(now - startedAt)} ago`);
  }
  return `Another deployment of this project is running: ${parts.join(', ')}.`;
}

async function findDeployment(
  client: PlatformClient,
  projectId: string,
  deploymentId: string,
  cliLog: CliLogger | undefined,
): Promise<DeploymentResponse | undefined> {
  try {
    const { deployments } = await client.listDeployments(projectId);
    return deployments.find((deployment) => deployment.id === deploymentId);
  } catch (err) {
    // The description is a courtesy; the conflict is reported either way.
    cliLog?.warn('deploy_conflict_lookup_failed', {
      deploymentId,
      error: err instanceof Error ? err.message : String(err),
    });
    return undefined;
  }
}

/**
 * Decide what to do about a deploy refused with HTTP 409. Resolves once the
 * finalize can be sent again, with the choice to reuse if it is refused again.
 * Throws a `DeployEventError` with the details when the deploy should stop:
 * outside a terminal, or when the user chooses to.
 */
export async function resolveDeployConflict({
  client,
  projectId,
  conflict,
  spinner: s,
  cliLog,
  choice,
  interactive = process.stdin.isTTY === true,
}: {
  client: PlatformClient;
  projectId: string;
  conflict: DeployConflictError;
  spinner: SpinnerResult;
  cliLog?: CliLogger;
  /** The answer to an earlier conflict in this deploy, so the user is asked once. */
  choice?: ConflictChoice;
  interactive?: boolean;
}): Promise<ConflictChoice> {
  const { deploymentId } = conflict;
  let deployment = await findDeployment(client, projectId, deploymentId, cliLog);
  const description = describeRunningDeployment(deploymentId, deployment);
  cliLog?.info('deploy_conflict_lookup', {
    deploymentId,
    found: deployment !== undefined,
    status: deployment?.status,
    commit: deployment?.commit,
    createdAt: deployment?.created_at,
  });

  if (!choice) {
    if (!interactive) {
      s.error('Deploy refused: another deploy is running');
      throw new DeployEventError(
        [
          description,
          `Wait for it to finish, or cancel it with \`void project cancel ${deploymentId}\`, then run \`void deploy\` again.`,
        ].join('\n'),
      );
    }
    s.clear();
    log.warn(description);
    const answer = await select<ConflictChoice | 'stop'>({
      message: 'What should this deploy do?',
      options: [
        {
          value: 'wait',
          label: 'Wait for it to finish, then deploy',
          hint: 'this deploy goes live after it',
        },
        ...(deployment ? [{ value: 'cancel' as const, label: 'Cancel it, then deploy' }] : []),
        { value: 'stop', label: 'Stop' },
      ],
    });
    if (isCancel(answer) || answer === 'stop') {
      throw new DeployEventError(`Deploy stopped. ${deploymentId} is still running.`);
    }
    choice = answer;
    cliLog?.info('deploy_conflict_choice', { deploymentId, choice });
    s.start('Finalizing deploy...');
  }

  if (choice === 'cancel' && deployment && !FINISHED_STATUSES.has(deployment.status)) {
    s.message(`Canceling ${deploymentId}...`);
    await client.cancelDeployment(projectId, deploymentId);
  }

  const startedAt = Date.now();
  while (deployment && !FINISHED_STATUSES.has(deployment.status)) {
    const activity = STATUS_ACTIVITIES.get(deployment.status) ?? deployment.status;
    s.message(`Waiting for ${deploymentId} (${activity}, ${formatAge(Date.now() - startedAt)})`);
    await sleep(CONFLICT_POLL_INTERVAL_MS);
    deployment = await findDeployment(client, projectId, deploymentId, cliLog);
  }
  if (!deployment) {
    // Nothing to watch: try again after one interval and let the platform say.
    s.message(`Waiting for ${deploymentId} to finish...`);
    await sleep(CONFLICT_POLL_INTERVAL_MS);
  } else {
    cliLog?.info('deploy_conflict_cleared', { deploymentId, status: deployment.status });
  }
  s.message('Finalizing deploy...');
  return choice;
}
