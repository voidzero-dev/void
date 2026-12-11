import { setTimeout as sleep } from 'node:timers/promises';
import type { SpinnerResult } from '@voidzero-dev/vite-plus-prompts';
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { DeployConflictError } from '../../src/cli/client.ts';
import type { DeploymentResponse, PlatformClient } from '../../src/cli/client.ts';
import { describeRunningDeployment, resolveDeployConflict } from '../../src/cli/deploy-conflict.ts';
import { DeployEventError } from '../../src/cli/deploy-helpers.ts';
import { select } from '../../src/cli/interactive-prompts.ts';

vi.mock('node:timers/promises', () => ({ setTimeout: vi.fn(async () => {}) }));
vi.mock('../../src/cli/interactive-prompts.ts', async (original) => ({
  ...(await original<typeof import('../../src/cli/interactive-prompts.ts')>()),
  select: vi.fn(),
  log: { warn: vi.fn(), info: vi.fn() },
}));

const NOW = Date.parse('2026-12-10T12:00:00.000Z');

function deployment(status: string): DeploymentResponse {
  return {
    id: 'dpl_1',
    status,
    source: 'cli',
    commit: '4f9c2e1a7b3d5f60',
    manifest: null,
    error_message: null,
    retained: false,
    applied_migrations: null,
    created_at: new Date(NOW - 3 * 60_000).toISOString(),
    deployed_at: null,
  };
}

/** A client whose deployment list shows `dpl_1` with each status in turn, then the last. */
function fakeClient(statuses: Array<string>) {
  let call = 0;
  const listDeployments = vi.fn(async () => {
    const status = statuses[Math.min(call++, statuses.length - 1)];
    return { deployments: [deployment(status)], activeDeploymentId: null };
  });
  const cancelDeployment = vi.fn(async () => ({
    ok: true,
    deploymentId: 'dpl_1',
    status: 'canceling',
  }));
  return {
    client: { listDeployments, cancelDeployment } as unknown as PlatformClient,
    listDeployments,
    cancelDeployment,
  };
}

function fakeSpinner() {
  return {
    start: vi.fn(),
    stop: vi.fn(),
    message: vi.fn(),
    clear: vi.fn(),
    error: vi.fn(),
  } as unknown as SpinnerResult & Record<'start' | 'error' | 'clear', ReturnType<typeof vi.fn>>;
}

const conflict = new DeployConflictError('dpl_1', 'deploy in progress');

beforeEach(() => {
  vi.mocked(select).mockReset();
  vi.mocked(sleep).mockClear();
});

describe('describeRunningDeployment', () => {
  it('names the commit, what it is doing and when it started', () => {
    expect(describeRunningDeployment('dpl_1', deployment('migrating'), NOW)).toBe(
      'Another deployment of this project is running: dpl_1 (4f9c2e1), running migrations, started 3 min ago.',
    );
  });

  it('falls back to the id when the list does not have it', () => {
    expect(describeRunningDeployment('op_1', undefined, NOW)).toBe(
      'Another deploy or rollback of this project is running (op_1).',
    );
  });
});

describe('resolveDeployConflict', () => {
  it('fails with what is running and how to clear it outside a terminal', async () => {
    const { client } = fakeClient(['uploading']);
    const spinner = fakeSpinner();

    const result = resolveDeployConflict({
      client,
      projectId: 'proj_1',
      conflict,
      spinner,
      interactive: false,
    });

    await expect(result).rejects.toBeInstanceOf(DeployEventError);
    await expect(result).rejects.toThrow(/dpl_1 \(4f9c2e1\), uploading/);
    await expect(result).rejects.toThrow('`void project cancel dpl_1`');
    expect(select).not.toHaveBeenCalled();
    expect(spinner.error).toHaveBeenCalled();
  });

  it('waits until the running deployment finishes when asked to', async () => {
    const { client, listDeployments, cancelDeployment } = fakeClient([
      'uploading',
      'prerendering',
      'live',
    ]);
    vi.mocked(select).mockResolvedValue('wait');

    const choice = await resolveDeployConflict({
      client,
      projectId: 'proj_1',
      conflict,
      spinner: fakeSpinner(),
      interactive: true,
    });

    expect(choice).toBe('wait');
    expect(listDeployments).toHaveBeenCalledTimes(3);
    expect(cancelDeployment).not.toHaveBeenCalled();
  });

  it('cancels the running deployment, then waits for it to stop', async () => {
    const { client, listDeployments, cancelDeployment } = fakeClient([
      'uploading',
      'canceling',
      'canceled',
    ]);
    vi.mocked(select).mockResolvedValue('cancel');

    await resolveDeployConflict({
      client,
      projectId: 'proj_1',
      conflict,
      spinner: fakeSpinner(),
      interactive: true,
    });

    expect(cancelDeployment).toHaveBeenCalledWith('proj_1', 'dpl_1');
    expect(listDeployments).toHaveBeenCalledTimes(3);
  });

  it('stops when the user says so', async () => {
    const { client } = fakeClient(['uploading']);
    vi.mocked(select).mockResolvedValue('stop');

    await expect(
      resolveDeployConflict({
        client,
        projectId: 'proj_1',
        conflict,
        spinner: fakeSpinner(),
        interactive: true,
      }),
    ).rejects.toThrow('Deploy stopped. dpl_1 is still running.');
  });

  it('asks again before canceling a different blocking deployment', async () => {
    const { client, listDeployments, cancelDeployment } = fakeClient(['uploading', 'canceled']);
    const options = { client, projectId: 'proj_1', spinner: fakeSpinner(), interactive: true };
    vi.mocked(select).mockResolvedValueOnce('cancel').mockResolvedValueOnce('stop');
    const choice = await resolveDeployConflict({ ...options, conflict });
    listDeployments.mockResolvedValueOnce({
      deployments: [{ ...deployment('uploading'), id: 'dpl_2' }],
      activeDeploymentId: null,
    });
    await expect(
      resolveDeployConflict({
        ...options,
        conflict: new DeployConflictError('dpl_2', 'deploy in progress'),
        choice,
      }),
    ).rejects.toThrow('Deploy stopped. dpl_2 is still running.');
    expect(cancelDeployment.mock.calls).toEqual([['proj_1', 'dpl_1']]);
  });

  it('waits one interval when the list already shows the blocking deployment finished', async () => {
    const { client } = fakeClient(['live']);
    const spinner = fakeSpinner();

    await resolveDeployConflict({
      client,
      projectId: 'proj_1',
      conflict,
      spinner,
      choice: 'wait',
      interactive: true,
    });

    expect(vi.mocked(sleep).mock.calls).toEqual([[5000]]);
    expect(spinner.message).toHaveBeenCalledWith('Waiting for dpl_1 to finish...');
  });

  it('reuses an earlier answer instead of asking again', async () => {
    const { client } = fakeClient(['uploading', 'live']);

    const choice = await resolveDeployConflict({
      client,
      projectId: 'proj_1',
      conflict,
      spinner: fakeSpinner(),
      choice: 'wait',
      interactive: true,
    });

    expect(choice).toBe('wait');
    expect(select).not.toHaveBeenCalled();
  });
});
