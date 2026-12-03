import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vite-plus/test';
import {
  ApiError,
  createApi,
  PLANTED_FILE,
  runSecuritySmoke,
  SmokeError,
} from '../../../scripts/security-smoke-flow.ts';
import type { Api } from '../../../scripts/security-smoke-flow.ts';
import { prepareSecuritySmokeFixture } from '../../../scripts/security-smoke-test.ts';

const message = (error: unknown) => (error instanceof Error ? error.message : '');
const ALL_SCANS = 'GET /operator/v1/security/scans?limit=100';
const short = (call: string) => (call === ALL_SCANS ? 'GET all scans' : call);
/** A scan of another project, as the operator list shows it. */
const other = (id: string, status: string, trigger = 'deploy') => ({
  ...scan(status),
  id,
  trigger,
  projectId: `p-${id}`,
  project: `app-${id}`,
  model: '@cf/deepseek-ai/deepseek-v4.1-flash-1017',
});
const cancel = (id: string) => `POST /operator/v1/security/scans/${id}/cancel {}`;
type Handler = (body: Record<string, unknown>) => unknown;
const scan = (status: string) => ({
  id: 'ss_1',
  status,
  statusReason: null,
  trigger: 'deploy',
  createdAt: '2026-11-30T00:00:00Z',
});

/** A fake platform. `routes` replaces the default answer for `METHOD path`. */
function harness(
  options: {
    mode?: string;
    deploy?: number;
    routes?: Record<string, Handler>;
    onDeploy?: (state: { mode: string; extra: Record<string, unknown> }) => void;
    signal?: AbortSignal;
  } = {},
) {
  const state = {
    mode: options.mode ?? 'disabled',
    revision: 7,
    now: 0,
    extra: {} as Record<string, unknown>,
  };
  const calls: Array<string> = [];
  const log: Array<string> = [];
  const scans = [[], [scan('queued')], [scan('running')], [scan('succeeded')]];
  const defaults: Record<string, Handler> = {
    'GET /operator/v1/session': () => ({
      capabilities: { securityAudits: true },
      hostedWorkerOperations: false,
    }),
    'GET /operator/v1/security/policy': () => ({
      policy: { mode: state.mode, revision: state.revision, ...state.extra },
    }),
    'POST /projects': () => ({ id: 'p1' }),
    'POST /operator/v1/security/policy': (body) => {
      if (body.dryRun) {
        return { expectedRevision: state.revision };
      }
      if (body.expectedRevision !== state.revision) {
        throw new ApiError('POST', '/operator/v1/security/policy', 409, 'revision_conflict');
      }
      state.mode = String(body.mode);
      state.revision++;
      return { ok: true };
    },
    'GET /projects/p1/security/scans?limit=10': () => ({
      scans: scans.shift() ?? [scan('running')],
    }),
    'GET /operator/v1/security/scans?limit=100': () => ({ scans: [] }),
    'GET /projects/p1/security/findings?state=open&limit=100': () => ({
      findings: [
        { id: 'F-2', severity: 'low', verdict: 'lead', file: 'routes/api/hello.ts' },
        { id: 'F-1', severity: 'critical', verdict: 'confirmed', file: PLANTED_FILE },
      ],
    }),
  };
  const api: Api = {
    async call<T>(
      method: string,
      path: string,
      call: { body?: unknown; signal?: AbortSignal } = {},
    ) {
      const key = `${method} ${path}`;
      if (call.signal?.aborted) {
        // As createApi: a stopped call fails before it is sent.
        throw new SmokeError(`${key} -> stopped`);
      }
      const body = (call.body ?? {}) as Record<string, unknown>;
      calls.push(call.body === undefined ? key : `${key} ${JSON.stringify(call.body)}`);
      return ((options.routes?.[key] ?? defaults[key])?.(body) ?? { ok: true }) as T;
    },
    async logout() {
      calls.push('logout');
    },
  };
  const run = () =>
    runSecuritySmoke({
      api,
      origin: 'https://api.platform.example.test',
      slug: 'security-smoke-test',
      deploy: async () => {
        calls.push('deploy');
        options.onDeploy?.(state);
        return options.deploy ?? 0;
      },
      sleep: async (ms) => {
        options.signal?.throwIfAborted();
        state.now += ms;
      },
      signal: options.signal,
      now: () => state.now,
      log: (line) => log.push(line),
    });
  return { state, calls, log, run };
}

describe('security smoke flow', () => {
  it('turns an Off policy on for the run, finds the planted bug, then undoes everything', async () => {
    const { state, calls, log, run } = harness();
    expect(await run()).toBe(0);
    expect(
      calls.filter((call) => !call.startsWith('GET /projects/p1/security/scans')).map(short),
    ).toEqual([
      'GET /operator/v1/session',
      'GET /operator/v1/security/policy',
      'POST /projects {"slug":"security-smoke-test"}',
      'POST /operator/v1/projects/p1/security/policy {"override":"always"}',
      'POST /operator/v1/projects/p1/security/budget {"monthlyUsd":5}',
      'GET all scans',
      'POST /operator/v1/security/policy {"mode":"public","dryRun":true}',
      'POST /operator/v1/security/policy {"mode":"public","expectedRevision":7}',
      'GET /operator/v1/security/policy',
      'deploy',
      'GET all scans',
      'GET all scans',
      'GET /projects/p1/security/findings?state=open&limit=100',
      // The scans to cancel are picked before Off. Off goes first, so no other deploy gets a
      // scan while the project goes.
      'GET all scans',
      'GET /operator/v1/security/policy',
      'POST /operator/v1/security/policy {"mode":"disabled","expectedRevision":8}',
      'DELETE /projects/p1',
      'logout',
    ]);
    expect(state.mode).toBe('disabled');
    expect(log).toContain('Finding F-1: severity critical, verdict confirmed.');
  });

  it('writes no policy when scanning is already on', async () => {
    const { state, calls, run } = harness({ mode: 'all' });
    expect(await run()).toBe(0);
    expect(calls.some((call) => call.startsWith('POST /operator/v1/security/policy'))).toBe(false);
    expect(calls).not.toContain(ALL_SCANS);
    expect(state.revision).toBe(7);
  });

  it('cancels only the scans of other projects that this run turned on, while its scan waits', async () => {
    let deployed = false;
    const { calls, log, run } = harness({
      onDeploy: () => (deployed = true),
      routes: {
        [ALL_SCANS]: () => ({
          scans: deployed
            ? [
                other('ks', 'running'),
                other('gate', 'queued', 'gate'),
                other('backfill', 'queued', 'backfill'),
                other('fallback', 'running', 'fallback'),
                other('done', 'succeeded'),
                other('old', 'running'),
              ]
            : [other('old', 'running')],
        }),
      },
    });
    expect(await run()).toBe(0);
    expect(calls.filter((call) => call.includes('/cancel'))).toEqual([cancel('ks')]);
    expect(log).toContain(
      "Scan old of project app-old (deploy, @cf/deepseek-ai/deepseek-v4.1-flash-1017) is already running; this run's scan may wait for it.",
    );
    expect(log).toContain(
      'Canceled Scan ks of project app-ks (deploy, @cf/deepseek-ai/deepseek-v4.1-flash-1017): it exists only because this run turned scanning on.',
    );
  });

  it('turns the policy Off, then cancels a scan that started after its own and before Off', async () => {
    let checked = false;
    const h = harness({
      routes: {
        [ALL_SCANS]: () => ({ scans: checked ? [other('ks', 'running')] : [] }),
        'GET /projects/p1/security/findings?state=open&limit=100': () => {
          checked = true;
          return {
            findings: [
              { id: 'F-1', severity: 'critical', verdict: 'confirmed', file: PLANTED_FILE },
            ],
          };
        },
      },
    });
    expect(await h.run()).toBe(0);
    const off = h.calls.indexOf(
      'POST /operator/v1/security/policy {"mode":"disabled","expectedRevision":8}',
    );
    expect(off).toBeGreaterThan(0);
    expect(h.calls.indexOf(cancel('ks'))).toBeGreaterThan(off);
    expect(h.calls.indexOf('DELETE /projects/p1')).toBeGreaterThan(h.calls.indexOf(cancel('ks')));
  });

  it('leaves alone a scan someone starts after this run turned the policy Off', async () => {
    let checked = false;
    let off = false;
    const h = harness({
      routes: {
        [ALL_SCANS]: () => ({
          scans: off
            ? [other('ks', 'running'), other('late', 'running')]
            : checked
              ? [other('ks', 'running')]
              : [],
        }),
        'GET /projects/p1/security/findings?state=open&limit=100': () => {
          checked = true;
          return {
            findings: [
              { id: 'F-1', severity: 'critical', verdict: 'confirmed', file: PLANTED_FILE },
            ],
          };
        },
        'POST /operator/v1/security/policy': (body) => {
          if (body.dryRun) {
            return { expectedRevision: h.state.revision };
          }
          h.state.mode = String(body.mode);
          h.state.revision++;
          off = body.mode === 'disabled';
          return { ok: true };
        },
      },
    });
    expect(await h.run()).toBe(0);
    expect(h.calls.filter((call) => call.includes('/cancel'))).toEqual([cancel('ks')]);
  });

  it('leaves other scans alone once someone else changed the policy', async () => {
    let deployed = false;
    const { calls, run } = harness({
      onDeploy: (state) => {
        deployed = true;
        state.extra = { defaultModel: '@cf/other' };
      },
      routes: { [ALL_SCANS]: () => ({ scans: deployed ? [other('ks', 'queued')] : [] }) },
    });
    expect(await run()).toBe(0);
    expect(calls.some((call) => call.includes('/cancel'))).toBe(false);
  });

  it('still cancels the scans this run caused after a signal stopped it', async () => {
    const stop = new AbortController();
    let deployed = false;
    const { calls, run } = harness({
      signal: stop.signal,
      onDeploy: () => {
        deployed = true;
        stop.abort();
      },
      routes: { [ALL_SCANS]: () => ({ scans: deployed ? [other('ks', 'running')] : [] }) },
    });
    expect(await run()).toBe(1);
    expect(calls).toContain(cancel('ks'));
    expect(calls.at(-1)).toBe('logout');
  });

  it('cancels nothing at cleanup when someone else already turned the policy Off', async () => {
    let deployed = false;
    const { calls, log, run } = harness({
      onDeploy: (state) => {
        deployed = true;
        state.mode = 'disabled';
      },
      routes: {
        [ALL_SCANS]: () => ({ scans: deployed ? [other('ks', 'running')] : [] }),
        'GET /projects/p1/security/scans?limit=10': () => ({ scans: [scan('succeeded')] }),
      },
    });
    expect(await run()).toBe(0);
    expect(log).toContain('Policy is already Off.');
    expect(calls.some((call) => call.includes('/cancel'))).toBe(false);
  });

  it('names the running scans in the manual steps when the policy restore fails', async () => {
    let deployed = false;
    const h = harness({
      onDeploy: () => (deployed = true),
      routes: {
        'GET /operator/v1/security/policy': () => {
          if (deployed) {
            throw new ApiError('GET', '/operator/v1/security/policy', 503);
          }
          return { policy: { mode: h.state.mode, revision: h.state.revision } };
        },
        'GET /projects/p1/security/scans?limit=10': () => ({ scans: [scan('succeeded')] }),
      },
    });
    expect(await h.run()).toBe(1);
    expect(h.log.at(-1)).toBe(
      'Manual cleanup needed on https://api.platform.example.test: void platform security policy disabled; cancel the running scans this run caused (void platform security scans)',
    );
  });

  it('takes a scan that ended meanwhile as done, and names a cancel that failed', async () => {
    let checked = false;
    const { calls, log, run } = harness({
      routes: {
        [ALL_SCANS]: () => ({
          scans: checked ? [other('ended', 'running'), other('stuck', 'running')] : [],
        }),
        'GET /projects/p1/security/findings?state=open&limit=100': () => {
          checked = true;
          return {
            findings: [
              { id: 'F-1', severity: 'critical', verdict: 'confirmed', file: PLANTED_FILE },
            ],
          };
        },
        'POST /operator/v1/security/scans/ended/cancel': () => {
          throw new ApiError('POST', '/operator/v1/security/scans/ended/cancel', 409);
        },
        'POST /operator/v1/security/scans/stuck/cancel': () => {
          throw new ApiError('POST', '/operator/v1/security/scans/stuck/cancel', 502);
        },
      },
    });
    expect(await run()).toBe(1);
    expect(calls).toContain('DELETE /projects/p1');
    expect(log).toContain(
      'Could not cancel scan stuck: POST /operator/v1/security/scans/stuck/cancel -> HTTP 502',
    );
    expect(log.at(-1)).toBe(
      'Manual cleanup needed on https://api.platform.example.test: void platform security cancel stuck',
    );
  });

  it('stops before any write when the capability is off', async () => {
    const { calls, log, run } = harness({
      routes: { 'GET /operator/v1/session': () => ({ capabilities: { securityAudits: false } }) },
    });
    expect(await run()).toBe(1);
    expect(calls).toEqual(['GET /operator/v1/session', 'logout']);
    expect(log.join('\n')).toContain('securityAudits capability is off');
  });

  it.each([
    ['the deploy fails', { deploy: 2 }, 'void deploy exited with code 2.'],
    [
      'the scan fails',
      {
        routes: { 'GET /projects/p1/security/scans?limit=10': () => ({ scans: [scan('failed')] }) },
      },
      'Scan ss_1 ended failed.',
    ],
    [
      'the planted bug is missed',
      {
        routes: {
          'GET /projects/p1/security/findings?state=open&limit=100': () => ({ findings: [] }),
        },
      },
      `has no open finding in ${PLANTED_FILE}`,
    ],
  ])('deletes the project and restores the policy when %s', async (_name, options, message) => {
    const { state, calls, log, run } = harness(options);
    expect(await run()).toBe(1);
    expect(log.join('\n')).toContain(message);
    expect(calls).toContain('DELETE /projects/p1');
    expect(calls.at(-1)).toBe('logout');
    expect(state.mode).toBe('disabled');
  });

  it('gives up at the deadline from the policy timeout', async () => {
    const { state, log, run } = harness({
      routes: { 'GET /projects/p1/security/scans?limit=10': () => ({ scans: [scan('running')] }) },
    });
    expect(await run()).toBe(1);
    expect(state.now).toBe(135 * 60_000);
    expect(log.join('\n')).toContain('No finished deploy scan before the deadline (ss_1 running)');
    expect(state.mode).toBe('disabled');
  });

  it('leaves the policy alone when someone else changed the mode', async () => {
    const { calls, log, run } = harness({ onDeploy: (state) => (state.mode = 'all') });
    expect(await run()).toBe(0);
    expect(log).toContain('Policy is now all; someone changed it, so it is left as is.');
    expect(calls.some((call) => call.includes('"mode":"disabled"'))).toBe(false);
  });

  it('leaves the policy alone when someone changed another setting during the run', async () => {
    const { calls, log, run } = harness({
      onDeploy: (state) => (state.extra = { defaultModel: '@cf/other' }),
    });
    expect(await run()).toBe(0);
    expect(log).toContain('Policy settings changed during the run, so it is left as is.');
    expect(calls.some((call) => call.includes('"mode":"disabled"'))).toBe(false);
  });

  it('checks the settings again when an admin changes the policy right after cleanup read it', async () => {
    let deployed = false;
    let changed = false;
    const h = harness({
      onDeploy: () => (deployed = true),
      routes: {
        'GET /operator/v1/security/policy': () => {
          const policy = { mode: h.state.mode, revision: h.state.revision };
          if (deployed && !changed) {
            changed = true;
            h.state.mode = 'all';
            h.state.revision++;
          }
          return { policy };
        },
      },
    });
    expect(await h.run()).toBe(0);
    expect(h.log).toContain('Policy is now all; someone changed it, so it is left as is.');
    expect(h.state.mode).toBe('all');
  });

  it('does not turn scanning off, and says so, when the apply call failed', async () => {
    const h = harness({
      routes: {
        'POST /operator/v1/security/policy': (body) => {
          if (body.dryRun) {
            return { expectedRevision: 7 };
          }
          h.state.mode = String(body.mode); // The server applied it, but the answer was lost.
          throw new SmokeError('POST /operator/v1/security/policy -> network error');
        },
      },
    });
    expect(await h.run()).toBe(1);
    expect(h.calls.some((call) => call.includes('"mode":"disabled"'))).toBe(false);
    expect(h.calls).toContain('DELETE /projects/p1');
    expect(h.log.at(-1)).toBe(
      'Manual cleanup needed on https://api.platform.example.test: void platform security policy disabled (only if this run turned it on)',
    );
  });

  it('finds and deletes the project by slug when the create answer was lost', async () => {
    const { calls, run } = harness({
      routes: {
        'POST /projects': () => {
          throw new SmokeError('POST /projects -> network error');
        },
        'GET /projects/resolve?slug=security-smoke-test': () => ({ project: { id: 'p1' } }),
      },
    });
    expect(await run()).toBe(1);
    expect(calls).toContain('DELETE /projects/p1');
    expect(calls.at(-1)).toBe('logout');
  });

  it('cleans up when a signal stops the run', async () => {
    const stop = new AbortController();
    const { state, calls, log, run } = harness({
      signal: stop.signal,
      onDeploy: () => stop.abort(),
    });
    expect(await run()).toBe(1);
    expect(log).toContain('Security smoke failed: stopped by a signal');
    expect(calls).toContain('DELETE /projects/p1');
    expect(calls.at(-1)).toBe('logout');
    expect(state.mode).toBe('disabled');
  });

  it('retries the restore once on a revision conflict', async () => {
    let conflicts = 0;
    const h = harness({
      routes: {
        'POST /operator/v1/security/policy': (body) => {
          if (body.mode === 'disabled' && !body.dryRun && conflicts++ === 0) {
            throw new ApiError('POST', '/operator/v1/security/policy', 409, 'revision_conflict');
          }
          if (!body.dryRun) {
            h.state.mode = String(body.mode);
          }
          return { expectedRevision: 7 };
        },
      },
    });
    expect(await h.run()).toBe(0);
    expect(conflicts).toBe(2);
    expect(h.state.mode).toBe('disabled');
  });

  it('still restores the policy and prints one manual line when the delete fails', async () => {
    const { state, log, run } = harness({
      routes: {
        'DELETE /projects/p1': () => {
          throw new ApiError('DELETE', '/projects/p1', 500);
        },
      },
    });
    expect(await run()).toBe(1);
    expect(state.mode).toBe('disabled');
    expect(log).toContain('Cleanup: DELETE /projects/p1 -> HTTP 500');
    expect(log.filter((line) => line.startsWith('Manual cleanup'))).toEqual([
      'Manual cleanup needed on https://api.platform.example.test: void project delete security-smoke-test --force',
    ]);
  });
});

describe('security smoke API client', () => {
  it('prints METHOD path -> status only, and sends operator calls with an operator token', async () => {
    const seen: Array<string> = [];
    const api = createApi({
      origin: 'https://api.platform.example.test',
      token: 'user-SECRET',
      fetch: async (url, init) => {
        const path = new URL(String(url)).pathname;
        const auth = new Headers(init?.headers).get('Authorization');
        seen.push(`${init?.method} ${path} ${auth} ${init?.redirect}`);
        if (path.startsWith('/operator/v1/session')) {
          return Response.json({ token: 'op-SECRET' });
        }
        if (path === '/operator/v1/security/policy') {
          return Response.json({ error: 'revision_conflict', echo: auth }, { status: 409 });
        }
        return new Response(`<html>${auth}</html>`, { status: 500 });
      },
      now: () => 0,
    });
    const failures = await Promise.all([
      api.call('POST', '/projects', { body: { slug: 'x' } }).catch(message),
      api.call('GET', '/operator/v1/security/policy', { operator: true }).catch(message),
    ]);
    expect(failures).toEqual([
      'POST /projects -> HTTP 500',
      'GET /operator/v1/security/policy -> HTTP 409 (revision_conflict)',
    ]);
    await api.logout();
    expect(seen).toEqual([
      'POST /projects Bearer user-SECRET manual',
      'POST /operator/v1/session Bearer user-SECRET manual',
      'GET /operator/v1/security/policy Bearer op-SECRET manual',
      'POST /operator/v1/session/logout Bearer op-SECRET manual',
    ]);
  });

  it('skips expired operator sessions and takes a 401 at logout as already logged out', async () => {
    let now = 0;
    let minted = 0;
    const loggedOut: Array<string> = [];
    const api = createApi({
      origin: 'https://api.platform.example.test',
      token: 'user-SECRET',
      fetch: async (url, init) => {
        const path = new URL(String(url)).pathname;
        const auth = new Headers(init?.headers).get('Authorization') ?? '';
        if (path === '/operator/v1/session') {
          return Response.json({ token: `op-${++minted}` });
        }
        if (path === '/operator/v1/session/logout') {
          loggedOut.push(auth);
          return Response.json({ error: 'unauthorized' }, { status: 401 });
        }
        return Response.json({ ok: true });
      },
      now: () => now,
    });
    await api.call('GET', '/operator/v1/security/policy', { operator: true });
    now = 45 * 60_000; // Renews: op-1 still has 15 minutes.
    await api.call('GET', '/operator/v1/security/policy', { operator: true });
    now = 70 * 60_000; // op-1 has expired.
    await api.logout();
    expect(minted).toBe(2);
    expect(loggedOut).toEqual(['Bearer op-2']);
  });
});

describe('security smoke fixture', () => {
  it('copies playground/spa with the planted route and without crons', () => {
    const fixture = prepareSecuritySmokeFixture();
    try {
      expect(readFileSync(join(fixture.root, PLANTED_FILE), 'utf8')).toContain(
        '"SELECT * FROM users WHERE email = \'" + email',
      );
      expect(existsSync(join(fixture.root, 'routes/api/users/index.ts'))).toBe(true);
      expect(existsSync(join(fixture.root, 'crons'))).toBe(false);
    } finally {
      fixture.cleanup();
    }
  });
});
