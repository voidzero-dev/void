import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vite-plus/test';
import { pathExists } from '../../../../test/path-exists.ts';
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
  model: '@cf/deepseek-ai/deepseek-v4.1-flash-1214',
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

const DETAIL = 'GET /operator/v1/security/scans/ss_1';
const session = (
  phase: string,
  index: number,
  outcome = 'submitted',
  detail: string | null = null,
) => ({
  phase,
  index,
  outcome,
  detail,
  turns: 4,
  modelCalls: 4,
});
/** What the scan detail route answers; `scan` and the rest replace the defaults. */
const detail = (
  overrides: {
    scan?: Record<string, unknown>;
    runner?: Record<string, unknown> | null;
    input?: Record<string, unknown> | null;
  } = {},
) => ({
  scan: {
    ...scan('succeeded'),
    errorClass: null,
    coverageNotes: ['first-scan'],
    coverageLabel: 'full scan (first scan) · 2 files',
    tier: 'full',
    filesScanned: 2,
    engine: 'void_loop',
    model: '@cf/test/model',
    modelCalls: 8,
    tokensIn: 800,
    tokensOut: 80,
    meteredUsd: 0.01,
    ...overrides.scan,
  },
  runner:
    overrides.runner === null
      ? null
      : {
          engineVersion: 'runner/1 void-loop/1',
          message: null,
          sessions: [session('hunt', 0), session('verify', 1)],
          ...overrides.runner,
        },
  input:
    overrides.input === null
      ? null
      : { full: true, files: [PLANTED_FILE, 'routes/api/hello.ts'], total: 2, ...overrides.input },
});
/** The scan list answers `status` from the first poll on. */
const ended = (status: string, statusReason: string | null = null) => ({
  'GET /projects/p1/security/scans?limit=10': () => ({
    scans: [{ ...scan(status), statusReason }],
  }),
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
    [DETAIL]: () => detail(),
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
      // Selected projects only: no other project without the rule always gets a scan.
      'POST /operator/v1/security/policy {"mode":"selected","dryRun":true}',
      'POST /operator/v1/security/policy {"mode":"selected","expectedRevision":7}',
      'GET /operator/v1/security/policy',
      'deploy',
      'GET all scans',
      'GET all scans',
      // Running: its input holds the planted file, so the wait goes on.
      DETAIL,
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
    expect(log).toContain(
      'Policy set to selected for this run: only projects with the rule always are scanned.',
    );
    expect(log).toContain('Policy set back to Off.');
    expect(log).toContain('Finding F-1: severity critical, verdict confirmed.');
  });

  it.each(['public', 'all', 'selected'])(
    'writes no policy when the mode is already %s',
    async (mode) => {
      const { state, calls, run } = harness({ mode });
      expect(await run()).toBe(0);
      expect(state.mode).toBe(mode);
      expect(calls.some((call) => call.startsWith('POST /operator/v1/security/policy'))).toBe(
        false,
      );
      expect(calls).not.toContain(ALL_SCANS);
      expect(state.revision).toBe(7);
    },
  );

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
    // Canceled while the run's scan waits, before cleanup turns the policy Off.
    expect(calls.indexOf(cancel('ks'))).toBeLessThan(
      calls.indexOf('POST /operator/v1/security/policy {"mode":"disabled","expectedRevision":8}'),
    );
    expect(log).toContain(
      "Scan old of project app-old (deploy, @cf/deepseek-ai/deepseek-v4.1-flash-1214) is already running; this run's scan may wait for it.",
    );
    expect(log).toContain(
      'Canceled Scan ks of project app-ks (deploy, @cf/deepseek-ai/deepseek-v4.1-flash-1214): it exists only because this run turned scanning on.',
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

  it.each(['public', 'all'])(
    'leaves other scans alone once someone switched the mode to %s',
    async (mode) => {
      let deployed = false;
      const { calls, run } = harness({
        onDeploy: (state) => {
          deployed = true;
          state.mode = mode;
        },
        routes: { [ALL_SCANS]: () => ({ scans: deployed ? [other('ks', 'queued')] : [] }) },
      });
      expect(await run()).toBe(0);
      // The wait, between the deploy and the findings check, read the policy for the scan it
      // found, and left it alone.
      const deploy = calls.indexOf('deploy');
      const findings = calls.indexOf('GET /projects/p1/security/findings?state=open&limit=100');
      expect(findings).toBeGreaterThan(deploy);
      const wait = calls.slice(deploy, findings);
      expect(wait).toContain(ALL_SCANS);
      expect(wait).toContain('GET /operator/v1/security/policy');
      expect(calls.some((call) => call.includes('/cancel'))).toBe(false);
    },
  );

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

  it.each(['public', 'all'])(
    'leaves the policy alone when someone else changed the mode to %s',
    async (mode) => {
      const { state, calls, log, run } = harness({ onDeploy: (s) => (s.mode = mode) });
      expect(await run()).toBe(0);
      expect(log).toContain(`Policy is now ${mode}; someone changed it, so it is left as is.`);
      expect(calls.some((call) => call.includes('"mode":"disabled"'))).toBe(false);
      expect(state.mode).toBe(mode);
    },
  );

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
    expect(h.log).toContain('Policy is selected, but this run cannot tell whether it set that.');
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

describe('security smoke diagnosis', () => {
  const FINDINGS = 'GET /projects/p1/security/findings?state=open&limit=100';
  /** The lines from the diagnosis header to the end of its likely causes. */
  const block = (log: Array<string>) => {
    const start = log.findIndex((line) => line.startsWith('Diagnosis for scan'));
    const end = log.findIndex((line, index) => index > start && !line.startsWith('  '));
    return start === -1 ? [] : log.slice(start, end === -1 ? undefined : end);
  };

  it('names the verify session that returned bad output when the scan ends incomplete', async () => {
    const { calls, log, run } = harness({
      routes: {
        ...ended('incomplete', 'run_incomplete'),
        [DETAIL]: () =>
          detail({
            scan: { status: 'incomplete', statusReason: 'run_incomplete' },
            runner: {
              sessions: [
                session('hunt', 0),
                session('verify', 1, 'bad_output', 'nothing_read'),
                session('verify', 2),
              ],
            },
          }),
        [FINDINGS]: () => ({ findings: [] }),
      },
    });
    expect(await run()).toBe(1);
    expect(block(log)).toEqual([
      'Diagnosis for scan ss_1:',
      '  status: incomplete:run_incomplete, error class none',
      '  engine: void_loop (runner/1 void-loop/1), model @cf/test/model, tier full (full scan (first scan) · 2 files)',
      `  files scanned: 2; input 2 files: ${PLANTED_FILE}, routes/api/hello.ts`,
      '  model calls: 8, tokens 800 in / 80 out, cost $0.01',
      '  coverage notes: first-scan',
      '  sessions (3):',
      '    hunt 0: submitted, 4 turns, 4 model calls',
      '    verify 1: bad_output (nothing_read), 4 turns, 4 model calls',
      '    verify 2: submitted, 4 turns, 4 model calls',
      '  findings (0 open):',
      '  likely cause:',
      '    - The verify session 1 returned bad output (nothing_read): its candidate stayed a lead, which made the scan incomplete, and an incomplete scan stores confirmed findings only.',
    ]);
    expect(log).toContain(
      'Security smoke failed: Scan ss_1 ended incomplete:run_incomplete. Likely cause: The verify session 1 returned bad output (nothing_read): its candidate stayed a lead, which made the scan incomplete, and an incomplete scan stores confirmed findings only.',
    );
    // Printed before cleanup deletes the project and its raw output.
    expect(calls.indexOf(FINDINGS)).toBeLessThan(calls.indexOf('DELETE /projects/p1'));
  });

  it('says the hunt marked its own run incomplete when every session reported', async () => {
    const { log, run } = harness({
      routes: {
        ...ended('incomplete', 'run_incomplete'),
        [DETAIL]: () => detail({ scan: { status: 'incomplete', statusReason: 'run_incomplete' } }),
      },
    });
    expect(await run()).toBe(1);
    expect(block(log)).toContain(
      '    - Every session sent a report, so the hunt marked its own run incomplete, or the findings did not fit one report.',
    );
    // The planted bug was reported, but the scan status alone fails the run.
    expect(block(log)).toContain(
      '    - The scan reported the planted bug (F-1, confirmed) but ended incomplete:run_incomplete.',
    );
    expect(block(log)).toContain(`    F-1 ${PLANTED_FILE}, critical, confirmed, open: `);
  });

  it('blames missing Worker source maps when the planted bug is reported under a bundled name', async () => {
    const bundled = '_worker/assets/search-BUBs8gKZ.js';
    const { log, run } = harness({
      routes: {
        [DETAIL]: () =>
          detail({
            scan: { coverageNotes: ['first-scan', 'no-source-maps'] },
            // Not all of the input is listed, so the running scan is not stopped early.
            input: { files: [bundled, '_worker/index.js'], total: 3 },
          }),
        [FINDINGS]: () => ({
          findings: [
            {
              id: 'F-1',
              severity: 'high',
              verdict: 'confirmed',
              state: 'open',
              file: bundled,
              line: 12,
              title: 'SQL injection\nin search',
            },
          ],
        }),
      },
    });
    expect(await run()).toBe(1);
    const lines = block(log);
    expect(lines).toContain('  coverage notes: first-scan, no-source-maps');
    expect(lines).toContain(
      `    F-1 ${bundled}:12, high, confirmed, open: SQL injection in search`,
    );
    expect(lines.slice(-2)).toEqual([
      `    - At least one Worker module had no source map (coverage note no-source-maps) (e.g. ${bundled}, _worker/index.js). Whether the scan input had ${PLANTED_FILE} is unknown, because its file list was unreadable or partial.`,
      `    - Finding F-1 in ${bundled} may be the planted bug, reported under a bundled file name instead of ${PLANTED_FILE}.`,
    ]);
    expect(log.join('\n')).toContain(
      `Security smoke failed: Scan ss_1 has no open finding in ${PLANTED_FILE}. Likely cause: At least one Worker module had no source map`,
    );
  });

  it('does not claim the planted file was missing when the scan input is unreadable', async () => {
    const { log, run } = harness({
      routes: {
        [DETAIL]: () =>
          detail({
            scan: { status: 'succeeded', coverageNotes: ['first-scan', 'no-source-maps'] },
            input: null,
          }),
        [FINDINGS]: () => ({ findings: [] }),
      },
    });
    expect(await run()).toBe(1);
    const text = block(log).join('\n');
    expect(text).toContain(
      `Whether the scan input had ${PLANTED_FILE} is unknown, because its file list was unreadable or partial.`,
    );
    expect(text).not.toContain('saw the planted route only as bundled code');
    expect(text).not.toContain(`The scan input`);
  });

  it('stops its own scan once the running input shows the planted file cannot be named', async () => {
    let polls = 0;
    const { calls, log, run } = harness({
      routes: {
        'GET /projects/p1/security/scans?limit=10': () => ({
          scans: [scan(polls++ === 0 ? 'queued' : 'running')],
        }),
        [DETAIL]: () =>
          // The input is built a poll after the scan starts. Then scope.json is in R2 a poll
          // before the row has its tier and notes: that poll does not stop the scan.
          polls < 3
            ? detail({ scan: { status: 'running' }, runner: null, input: null })
            : polls < 4
              ? detail({
                  scan: { status: 'running', tier: null, coverageNotes: [] },
                  runner: null,
                  input: { files: ['_worker/assets/search-B1.js', '_worker/index.js'], total: 2 },
                })
              : detail({
                  scan: { status: 'running', coverageNotes: ['first-scan', 'no-source-maps'] },
                  runner: null,
                  input: { files: ['_worker/assets/search-B1.js', '_worker/index.js'], total: 2 },
                }),
        [FINDINGS]: () => ({ findings: [] }),
      },
    });
    expect(await run()).toBe(1);
    expect(calls.filter((call) => call === DETAIL)).toHaveLength(3);
    expect(calls).toContain(cancel('ss_1'));
    expect(calls.indexOf(cancel('ss_1'))).toBeLessThan(calls.indexOf('DELETE /projects/p1'));
    expect(log).toContain('Canceled scan ss_1: it cannot report the planted bug.');
    expect(block(log)).toContain('  sessions: unknown (no runner status for this scan)');
    expect(log).toContain(
      `Security smoke failed: Scan ss_1 cannot report the planted bug: its input has no ${PLANTED_FILE}. Likely cause: At least one Worker module had no source map (coverage note no-source-maps) and the scan input had no ${PLANTED_FILE}, so the scan saw the planted route only as bundled code (e.g. _worker/assets/search-B1.js, _worker/index.js). Check that the Worker build emits .map modules and an original sources file beside the Worker directory, which the CLI uploads with them.`,
    );
  });

  it('reads the runner sessions once more when the scan ended before its raw output landed', async () => {
    let reads = 0;
    const { state, log, run } = harness({
      routes: {
        ...ended('incomplete', 'call_cap'),
        [DETAIL]: () =>
          detail({
            scan: { status: 'incomplete', statusReason: 'call_cap' },
            runner:
              reads++ === 0 ? null : { sessions: [session('hunt', 0, 'stopped', 'scan_calls')] },
          }),
        [FINDINGS]: () => ({ findings: [] }),
      },
    });
    expect(await run()).toBe(1);
    expect(reads).toBe(2);
    expect(state.now).toBe(10_000);
    expect(block(log)).toContain('    hunt 0: stopped (scan_calls), 4 turns, 4 model calls');
    // The policy limit comes first, so the failure line names the setting to raise.
    expect(block(log).slice(-2)).toEqual([
      '    - The scan used up its model-call limit (call_cap, policy limits.modelCallsPerScan).',
      '    - The hunt session 0 was stopped by a limit (scan_calls).',
    ]);
    expect(log.join('\n')).toContain(
      'Likely cause: The scan used up its model-call limit (call_cap, policy limits.modelCallsPerScan).',
    );
  });

  it('falls back to the scan list on an API with no detail route', async () => {
    const { log, run } = harness({
      routes: {
        ...ended('failed', 'infrastructure'),
        [DETAIL]: () => {
          throw new ApiError('GET', '/operator/v1/security/scans/ss_1', 404);
        },
        'GET /operator/v1/security/scans?project=p1&limit=10': () => ({
          scans: [
            { ...scan('failed'), statusReason: 'infrastructure', modelCalls: 0, filesScanned: 3 },
          ],
        }),
      },
    });
    expect(await run()).toBe(1);
    const lines = block(log);
    expect(lines).toContain('  coverage notes: unknown');
    expect(lines).toContain('  sessions: unknown (this API has no scan detail route yet)');
    expect(lines).toContain('    - The scanner failed on infrastructure (no error class).');
  });

  it('prints the scan row and findings when the detail route fails', async () => {
    const { calls, log, run } = harness({
      routes: {
        ...ended('incomplete', 'call_cap'),
        [DETAIL]: () => {
          throw new ApiError('GET', '/operator/v1/security/scans/ss_1', 500);
        },
        'GET /operator/v1/security/scans?project=p1&limit=10': () => ({
          scans: [
            {
              ...scan('incomplete'),
              statusReason: 'call_cap',
              coverageNotes: ['first-scan'],
              modelCalls: 40,
              filesScanned: 2,
            },
          ],
        }),
      },
    });
    expect(await run()).toBe(1);
    const lines = block(log);
    expect(lines).toContain('  status: incomplete:call_cap, error class none');
    expect(lines).toContain('  coverage notes: first-scan');
    expect(lines).toContain('  sessions: unknown (the scan detail read failed with HTTP 500)');
    expect(lines).toContain(`    F-1 ${PLANTED_FILE}, critical, confirmed, open: `);
    expect(lines).toContain(
      '    - The scan used up its model-call limit (call_cap, policy limits.modelCallsPerScan).',
    );
    expect(log).not.toContain('Could not read scan diagnostics');
    // Printed before cleanup deletes the project and its raw output.
    expect(calls.lastIndexOf(FINDINGS)).toBeLessThan(calls.indexOf('DELETE /projects/p1'));
  });

  it.each([
    [
      'container_start_timeout',
      { ms: 120_000, starts: 1 },
      'The scanner container did not start within 120 s (container_start_timeout).',
      '120 s, 1 start',
    ],
    [
      'container_start_failed',
      { ms: 4240, starts: 2 },
      'The scanner container stopped while starting (container_start_failed).',
      '4.2 s, 2 starts',
    ],
  ])(
    'says in plain words when the scanner container did not start (%s)',
    async (errorClass, containerStart, cause, start) => {
      const { log, run } = harness({
        routes: {
          ...ended('failed', 'infrastructure'),
          [DETAIL]: () => ({
            ...detail({
              scan: { status: 'failed', statusReason: 'infrastructure', errorClass },
              runner: null,
            }),
            containerStart,
          }),
        },
      });
      expect(await run()).toBe(1);
      const lines = block(log);
      expect(lines).toContain(`    - ${cause}`);
      expect(lines).toContain(`  container start: ${start}`);
    },
  );

  it('says which raw output part the API could not read', async () => {
    const { log, run } = harness({
      routes: {
        ...ended('incomplete', 'run_incomplete'),
        [DETAIL]: () => ({
          ...detail({
            scan: { status: 'incomplete', statusReason: 'run_incomplete' },
            runner: null,
            input: null,
          }),
          unreadable: ['runner', 'input'],
        }),
      },
    });
    expect(await run()).toBe(1);
    const lines = block(log);
    expect(lines).toContain(
      '  files scanned: 2; input files unknown (the API could not read them)',
    );
    expect(lines).toContain('  sessions: unknown (the API could not read the runner status)');
  });

  it('prints the scan row and findings when the detail read has a network error', async () => {
    const { calls, log, run } = harness({
      routes: {
        ...ended('incomplete', 'call_cap'),
        [DETAIL]: () => {
          // What createApi throws when fetch rejects, a 60 s timeout included.
          throw new SmokeError(`${DETAIL} -> network error`);
        },
      },
    });
    expect(await run()).toBe(1);
    const lines = block(log);
    expect(lines).toContain('  status: incomplete:call_cap, error class none');
    expect(lines).toContain(
      '  sessions: unknown (the scan detail read failed with a network error)',
    );
    expect(lines).toContain(`    F-1 ${PLANTED_FILE}, critical, confirmed, open: `);
    expect(log).not.toContain('Could not read scan diagnostics');
    expect(calls.lastIndexOf(FINDINGS)).toBeLessThan(calls.indexOf('DELETE /projects/p1'));
  });

  it.each([
    ['HTTP 503', () => new ApiError('GET', FINDINGS.slice(4), 503)],
    // What createApi throws when fetch rejects, a 60 s timeout included.
    ['a network error', () => new SmokeError(`${FINDINGS} -> network error`)],
  ])('prints the scan detail when the findings read fails with %s', async (failed, failure) => {
    const { calls, log, run } = harness({
      routes: {
        ...ended('incomplete', 'run_incomplete'),
        [DETAIL]: () =>
          detail({
            scan: { status: 'incomplete', statusReason: 'run_incomplete' },
            runner: { sessions: [session('hunt', 0), session('verify', 1, 'bad_output')] },
          }),
        [FINDINGS]: () => {
          throw failure();
        },
      },
    });
    expect(await run()).toBe(1);
    const lines = block(log);
    expect(lines).toContain('  coverage notes: first-scan');
    expect(lines).toContain('  sessions (2):');
    expect(lines).toContain('    verify 1: bad_output, 4 turns, 4 model calls');
    expect(lines).toContain(`  findings: unknown (read failed: ${failed})`);
    expect(lines).not.toContain('  findings (0 open):');
    expect(lines).toContain(
      '    - The verify session 1 returned bad output: its candidate stayed a lead, which made the scan incomplete, and an incomplete scan stores confirmed findings only.',
    );
    expect(log).not.toContain('Could not read scan diagnostics');
    // Printed before cleanup deletes the project and its raw output.
    expect(calls.lastIndexOf(FINDINGS)).toBeLessThan(calls.indexOf('DELETE /projects/p1'));
  });

  it('does not say the model missed the planted bug when the findings are unknown', async () => {
    const { log, run } = harness({
      routes: {
        // The list row ended failed; the detail, read later, says succeeded.
        ...ended('failed', 'infrastructure'),
        [FINDINGS]: () => {
          throw new ApiError('GET', FINDINGS.slice(4), 503);
        },
      },
    });
    expect(await run()).toBe(1);
    expect(block(log).slice(-2)).toEqual([
      '  likely cause:',
      '    - The scan succeeded, but the findings read failed with HTTP 503, so it is unknown whether it reported the planted bug.',
    ]);
  });

  it('prints the findings when the scan detail and the scan list reads both fail', async () => {
    const { calls, log, run } = harness({
      routes: {
        ...ended('incomplete', 'call_cap'),
        [DETAIL]: () => {
          throw new ApiError('GET', DETAIL.slice(4), 500);
        },
        'GET /operator/v1/security/scans?project=p1&limit=10': () => {
          throw new ApiError('GET', '/operator/v1/security/scans?project=p1&limit=10', 503);
        },
      },
    });
    expect(await run()).toBe(1);
    const lines = block(log);
    expect(lines).toContain('  status: incomplete:call_cap, error class none');
    // The detail read's own failure, not the list read's.
    expect(lines).toContain('  sessions: unknown (the scan detail read failed with HTTP 500)');
    expect(lines).toContain(`    F-1 ${PLANTED_FILE}, critical, confirmed, open: `);
    expect(calls.lastIndexOf(FINDINGS)).toBeLessThan(calls.indexOf('DELETE /projects/p1'));
  });

  it('does not blame the detail read when an older API has no detail route and the list read fails', async () => {
    const { log, run } = harness({
      routes: {
        ...ended('incomplete', 'call_cap'),
        [DETAIL]: () => {
          throw new ApiError('GET', DETAIL.slice(4), 404);
        },
        'GET /operator/v1/security/scans?project=p1&limit=10': () => {
          throw new ApiError('GET', '/operator/v1/security/scans?project=p1&limit=10', 503);
        },
      },
    });
    expect(await run()).toBe(1);
    expect(block(log)).toContain('  sessions: unknown (this API has no scan detail route yet)');
  });

  it('prints the diagnosis when the findings read of a succeeded scan fails', async () => {
    const { calls, log, run } = harness({
      routes: {
        [FINDINGS]: () => {
          throw new ApiError('GET', FINDINGS.slice(4), 503);
        },
      },
    });
    expect(await run()).toBe(1);
    const lines = block(log);
    expect(lines).toContain('  findings: unknown (read failed: HTTP 503)');
    expect(lines.slice(-1)).toEqual([
      '    - The scan succeeded, but the findings read failed with HTTP 503, so it is unknown whether it reported the planted bug.',
    ]);
    // The findings are read once: the diagnosis does not read them again.
    expect(calls.filter((call) => call === FINDINGS)).toHaveLength(1);
    expect(log).toContain(`Security smoke failed: ${FINDINGS} -> HTTP 503`);
    expect(calls.indexOf(FINDINGS)).toBeLessThan(calls.indexOf('DELETE /projects/p1'));
  });

  it('keeps the scan failure line when the diagnosis cannot render an unexpected answer', async () => {
    const { log, run } = harness({
      routes: {
        ...ended('incomplete', 'call_cap'),
        // No files list: the block cannot be rendered.
        [DETAIL]: () => ({ ...detail(), input: { full: true, total: 1 } }),
      },
    });
    expect(await run()).toBe(1);
    expect(block(log)).toEqual([]);
    expect(log.some((line) => line.startsWith('Could not read scan diagnostics: '))).toBe(true);
    expect(log).toContain('Security smoke failed: Scan ss_1 ended incomplete:call_cap.');
  });

  it('names a findings answer without a findings list, not an undefined read failure', async () => {
    const { log, run } = harness({
      routes: {
        ...ended('incomplete', 'call_cap'),
        [FINDINGS]: () => ({ findings: { a: 1 } }),
      },
    });
    expect(await run()).toBe(1);
    expect(block(log)).toContain(
      '  findings: unknown (read failed: an error (the findings answer has no findings list))',
    );
  });

  it('stops at once when a signal stops the findings read of the diagnosis', async () => {
    const stop = new AbortController();
    const { calls, log, run } = harness({
      signal: stop.signal,
      routes: {
        ...ended('incomplete', 'call_cap'),
        [FINDINGS]: () => {
          stop.abort();
          throw new SmokeError(`${FINDINGS} -> stopped`);
        },
      },
    });
    expect(await run()).toBe(1);
    expect(block(log)).toEqual([]);
    expect(log).toContain('Security smoke failed: stopped by a signal');
    expect(calls).toContain('DELETE /projects/p1');
  });

  it.each([
    ['HTTP 500', () => new ApiError('GET', '/operator/v1/security/scans/ss_1', 500)],
    ['a network error', () => new SmokeError(`${DETAIL} -> network error`)],
  ])('keeps the first detail when the read once more fails with %s', async (_, failure) => {
    let reads = 0;
    const { state, log, run } = harness({
      routes: {
        ...ended('incomplete', 'call_cap'),
        [DETAIL]: () => {
          if (reads++ > 0) {
            throw failure();
          }
          return detail({ scan: { status: 'incomplete', statusReason: 'call_cap' }, runner: null });
        },
      },
    });
    expect(await run()).toBe(1);
    expect(reads).toBe(2);
    expect(state.now).toBe(10_000);
    const lines = block(log);
    expect(lines).toContain('  coverage notes: first-scan');
    expect(lines).toContain('  sessions: unknown (no runner status for this scan)');
    expect(lines).toContain(`    F-1 ${PLANTED_FILE}, critical, confirmed, open: `);
  });

  it('stops checking the running input after the detail route fails', async () => {
    let polls = 0;
    const { calls, log, run } = harness({
      routes: {
        'GET /projects/p1/security/scans?limit=10': () => ({
          scans: [scan(polls++ < 3 ? 'running' : 'succeeded')],
        }),
        [DETAIL]: () => {
          throw new ApiError('GET', '/operator/v1/security/scans/ss_1', 500);
        },
      },
    });
    expect(await run()).toBe(0);
    expect(polls).toBe(4);
    expect(calls.filter((call) => call === DETAIL)).toHaveLength(1);
    expect(log).toContain('Could not read scan ss_1: the scan detail read failed with HTTP 500.');
  });

  it('prints the diagnosis of a scan still running at the deadline', async () => {
    const { log, run } = harness({ routes: ended('running') });
    expect(await run()).toBe(1);
    expect(block(log)[0]).toBe('Diagnosis for scan ss_1:');
    expect(log.at(-1)).not.toContain('Manual cleanup');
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
  it('copies playground/spa with the planted route and without crons', async () => {
    const fixture = await prepareSecuritySmokeFixture();
    try {
      expect(await readFile(join(fixture.root, PLANTED_FILE), 'utf8')).toContain(
        '"SELECT * FROM users WHERE email = \'" + email',
      );
      expect(await pathExists(join(fixture.root, 'routes/api/users/index.ts'))).toBe(true);
      expect(await pathExists(join(fixture.root, 'crons'))).toBe(false);
    } finally {
      await fixture.cleanup();
    }
  });
});
