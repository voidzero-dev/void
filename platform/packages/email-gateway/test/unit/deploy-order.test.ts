import { setTimeout as delay } from 'node:timers/promises';
import { describe, expect, it } from 'vite-plus/test';
import { deployWorkers } from '../../../../scripts/deploy-workers.ts';

describe('hosted deploy order', () => {
  it.each(['production', 'staging'] as const)('respects Worker dependencies in %s', async (env) => {
    const prefix = env === 'production' ? 'deploy:' : 'deploy:staging:';
    const events: Array<string> = [];
    await deployWorkers(env, async (task) => {
      expect(task.startsWith(prefix)).toBe(true);
      const worker = task.slice(prefix.length);
      events.push(worker);
      await Promise.resolve();
      events.push('done ' + worker);
    });

    expect(events.slice(0, 2).sort()).toEqual(['email-gateway', 'tail']);
    // Dispatch sends logs to tail. The new API can serve confirmation forms
    // only once the gateway can relay them, and the dashboard uses the API.
    expect(events.slice(2, 4).sort()).toEqual(['done email-gateway', 'done tail']);
    expect(events.slice(4)).toEqual([
      'dispatch',
      'done dispatch',
      'api',
      'done api',
      'proxy',
      'done proxy',
      'dashboard',
      'done dashboard',
    ]);
  });

  it('drains in-flight deploys after a failure without starting dispatch or migrations', async () => {
    const done: Array<string> = [];
    const result = deployWorkers('production', async (task) => {
      if (task === 'deploy:email-gateway') {
        throw new Error('gateway failed');
      }
      await delay(10);
      done.push(task);
    });
    await expect(result).rejects.toThrow('gateway failed');
    expect(done.sort()).toEqual(['deploy:tail']);
  });

  it.each(['dispatch', 'api', 'proxy'])('stops on %s failure', async (worker) => {
    const tasks: Array<string> = [];
    await expect(
      deployWorkers('staging', async (task) => {
        tasks.push(task);
        if (task === 'deploy:staging:' + worker) {
          throw new Error('deploy failed');
        }
      }),
    ).rejects.toThrow('deploy failed');
    expect(tasks.at(-1)).toBe('deploy:staging:' + worker);
  });
});
