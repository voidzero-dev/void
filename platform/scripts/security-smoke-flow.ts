/**
 * The release smoke for security audits, without any I/O of its own. The entry
 * (security-smoke-test.ts) passes in fetch, the deploy step and the clock, so tests can
 * run every step offline. See security-smoke-test.md.
 */
import { SECURITY_ERRORS } from '../../packages/platform/src/security-policy.ts';
import { STAGING_API } from './kitchen-sink-staging-env-setup.ts';

export const PRODUCTION_API = 'https://api.void.cloud';
/** The route the fixture plants; the scan must report a finding in it. */
export const PLANTED_FILE = 'routes/api/users/search.ts';
const OPERATOR_SESSION_LIFE_MS = 60 * 60 * 1000; // What the server gives.
const OPERATOR_SESSION_MS = 40 * 60 * 1000; // Renew well before that.
const POLL_MS = 15_000;
const WAITING = new Set(['pending_input', 'queued', 'running']);
/** The newest scans of the whole platform. A run makes far fewer than this. */
const ALL_SCANS = '/operator/v1/security/scans?limit=100';
/**
 * Scans the platform starts on its own while the policy is on. Made while this run had it
 * on, they exist because of the run, and one running on the default `@cf` model holds the
 * only slot for that model, so the run's own scan waits for it. Scans someone asked for are
 * never canceled: gate, rescan, local and backfill, and fallback, which can follow a gate scan
 * or a rescan.
 */
const POLICY_TRIGGERS = new Set(['deploy', 'recovery', 'exposure', 'sweep']);
// Only these error codes are printed; any other response text stays out of the log.
const KNOWN_CODES = new Set([
  'revision_conflict',
  ...Object.values(SECURITY_ERRORS).map((entry) => entry.code),
]);

export class SmokeError extends Error {}

/** Checks the target before any network call. Throws a SmokeError with the fix. */
export function readTarget(env: Record<string, string | undefined>) {
  const raw = env.SECURITY_SMOKE_API_URL;
  if (!raw) {
    throw new SmokeError('Set SECURITY_SMOKE_API_URL to the https origin of a test platform API.');
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new SmokeError('SECURITY_SMOKE_API_URL is not a URL.');
  }
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  ) {
    throw new SmokeError(
      'SECURITY_SMOKE_API_URL must be an https origin with no credentials, path, query or fragment.',
    );
  }
  const host = url.hostname;
  if (host.endsWith('.')) {
    throw new SmokeError('SECURITY_SMOKE_API_URL must not end its host name with a dot.');
  }
  const voidCloud = host === 'void.cloud' || host.endsWith('.void.cloud');
  if (url.origin === PRODUCTION_API || (voidCloud && url.origin !== STAGING_API)) {
    throw new SmokeError('The security smoke never runs against the hosted production API.');
  }
  if (env.SECURITY_SMOKE_CONFIRM !== url.origin) {
    throw new SmokeError(`Set SECURITY_SMOKE_CONFIRM=${url.origin} to confirm the target.`);
  }
  if (!env.VOID_TOKEN) {
    throw new SmokeError(`Set VOID_TOKEN to an admin login token for ${url.origin}.`);
  }
  return { origin: url.origin, token: env.VOID_TOKEN };
}

/** Replaces every secret in `text` with `***`. */
export function redact(text: string, secrets: ReadonlyArray<string | undefined>): string {
  let out = text;
  for (const secret of secrets) {
    if (secret) {
      out = out.split(secret).join('***');
    }
  }
  return out;
}

/** Its message is `METHOD path -> HTTP status`, never the response body. */
export class ApiError extends Error {
  readonly status: number;
  readonly code?: string;
  constructor(method: string, path: string, status: number, code?: string) {
    super(`${method} ${path} -> HTTP ${status}${code ? ` (${code})` : ''}`);
    this.status = status;
    this.code = code;
  }
}

type CallOptions = { body?: unknown; operator?: boolean; timeoutMs?: number; signal?: AbortSignal };
export type Api = {
  call<T = Record<string, unknown>>(
    method: string,
    path: string,
    options?: CallOptions,
  ): Promise<T>;
  /** Ends every operator session this run made. */
  logout(): Promise<void>;
};

/** A small API client: one origin, no redirects, user or operator token. */
export function createApi(options: {
  origin: string;
  token: string;
  headers?: Record<string, string>;
  fetch: typeof fetch;
  now: () => number;
}): Api {
  const sessions: Array<{ token: string; mintedAt: number }> = [];
  const send = async <T>(method: string, path: string, token: string, call: CallOptions = {}) => {
    let response: Response;
    try {
      response = await options.fetch(`${options.origin}${path}`, {
        method,
        redirect: 'manual',
        signal: AbortSignal.any([
          AbortSignal.timeout(call.timeoutMs ?? 60_000),
          ...(call.signal ? [call.signal] : []),
        ]),
        headers: {
          ...options.headers,
          Authorization: `Bearer ${token}`,
          ...(call.body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        ...(call.body === undefined ? {} : { body: JSON.stringify(call.body) }),
      });
    } catch {
      throw new SmokeError(
        `${method} ${path} -> ${call.signal?.aborted ? 'stopped' : 'network error'}`,
      );
    }
    let json: Record<string, unknown> | undefined;
    try {
      // A JSON.parse error quotes the text, so its message is never used.
      json = JSON.parse(await response.text()) as Record<string, unknown>;
    } catch {
      // Not JSON: refused below.
    }
    if (!response.ok || !json) {
      const code = typeof json?.error === 'string' && KNOWN_CODES.has(json.error) ? json.error : '';
      throw new ApiError(
        method,
        path,
        response.status,
        response.ok ? 'not JSON' : code || undefined,
      );
    }
    return json as T;
  };
  const operatorToken = async () => {
    const current = sessions.at(-1);
    if (current && options.now() - current.mintedAt < OPERATOR_SESSION_MS) {
      return current.token;
    }
    const path = '/operator/v1/session';
    const { token } = await send<{ token: string }>('POST', path, options.token, { body: {} });
    sessions.push({ token, mintedAt: options.now() });
    return token;
  };
  return {
    async call(method, path, call = {}) {
      return send(method, path, call.operator ? await operatorToken() : options.token, call);
    },
    async logout() {
      for (let session = sessions.pop(); session; session = sessions.pop()) {
        // An expired session is already unusable, and the server answers 401 for it.
        if (options.now() - session.mintedAt >= OPERATOR_SESSION_LIFE_MS) {
          continue;
        }
        try {
          await send('POST', '/operator/v1/session/logout', session.token, { body: {} });
        } catch (error) {
          if (!(error instanceof ApiError) || error.status !== 401) {
            throw error;
          }
        }
      }
    },
  };
}

type Policy = {
  mode: string;
  revision: number;
  limits?: { modelCallsPerScan?: number; timeoutMinutes?: number };
  [key: string]: unknown;
};

/** What an admin set: everything but the probe result and the revision the probe bumps. */
function adminSettings({ revision: _revision, entitlement: _entitlement, ...rest }: Policy) {
  return JSON.stringify(rest);
}
type Scan = {
  id: string;
  status: string;
  statusReason: string | null;
  trigger: string;
  createdAt: string;
};
type Finding = { id: string; severity: string | null; verdict: string; file?: string | null };
type PlatformScan = Scan & { projectId: string; project: string; model: string | null };

/**
 * The scans this run turned on: any scan that was not waiting or running before the run
 * turned the policy on. `settings` are the policy settings the run applied.
 */
type Window = {
  projectId: string;
  before: ReadonlySet<string>;
  settings: string;
  canceled: Set<string>;
  reported: Set<string>;
};

export type SmokeDeps = {
  api: Api;
  origin: string;
  slug: string;
  /** Deploys the fixture as `slug`; resolves to the CLI exit code. */
  deploy(slug: string): Promise<number>;
  sleep(ms: number): Promise<void>;
  now(): number;
  log(line: string): void;
  /** Aborts on SIGINT/SIGTERM: the run stops, then cleanup runs without it. */
  signal?: AbortSignal;
};

/** `unsure`: the apply call failed, so the server may or may not have turned scanning on. */
type Restore = { kind: 'none' } | { kind: 'unsure' } | { kind: 'ours'; settings: string };

const describe = (error: unknown) => (error instanceof Error ? error.message : 'Unknown error.');

/** Runs the smoke and always cleans up. Resolves to the process exit code. */
export async function runSecuritySmoke(d: SmokeDeps): Promise<number> {
  const op = { operator: true, signal: d.signal };
  const user = { signal: d.signal };
  let projectId: string | undefined;
  let createTried = false;
  let restore: Restore = { kind: 'none' };
  let window: Window | undefined;
  let ok = false;
  try {
    const session = await d.api.call<{
      capabilities?: { securityAudits?: boolean };
      hostedWorkerOperations?: boolean;
    }>('GET', '/operator/v1/session', op);
    if (session.hostedWorkerOperations && d.origin !== STAGING_API) {
      throw new SmokeError(
        `${d.origin} is a hosted platform but not staging. Nothing was changed.`,
      );
    }
    if (!session.capabilities?.securityAudits) {
      throw new SmokeError(`securityAudits capability is off on ${d.origin}. Nothing was changed.`);
    }
    const { policy: before } = await d.api.call<{ policy: Policy }>(
      'GET',
      '/operator/v1/security/policy',
      op,
    );
    d.log(`Policy before: mode ${before.mode}, revision ${before.revision}.`);
    d.log(
      `Scan limits: ${before.limits?.modelCallsPerScan ?? 'unknown'} model calls, ${before.limits?.timeoutMinutes ?? 'unknown'} minutes.`,
    );

    createTried = true;
    const project = await d.api.call<{ id: string }>('POST', '/projects', {
      ...user,
      body: { slug: d.slug },
    });
    projectId = project.id;
    d.log(`Created project ${d.slug} (${projectId}).`);
    const base = `/operator/v1/projects/${encodeURIComponent(projectId)}/security`;
    await d.api.call('POST', `${base}/policy`, { ...op, body: { override: 'always' } });
    await d.api.call('POST', `${base}/budget`, { ...op, body: { monthlyUsd: 5 } });

    if (before.mode === 'disabled') {
      const earlier = await listPlatformScans(d, d.signal);
      for (const scan of earlier) {
        if (scan.status === 'running') {
          d.log(`${describeScan(scan)} is already running; this run's scan may wait for it.`);
        }
      }
      const preview = await d.api.call<{ expectedRevision: number }>(
        'POST',
        '/operator/v1/security/policy',
        { ...op, body: { mode: 'public', dryRun: true } },
      );
      restore = { kind: 'unsure' };
      // Leaving Off runs the entitlement probe and sets up the scanner: minutes long.
      await d.api.call('POST', '/operator/v1/security/policy', {
        ...op,
        body: { mode: 'public', expectedRevision: preview.expectedRevision },
        timeoutMs: 30 * 60_000,
      });
      const { policy: applied } = await d.api.call<{ policy: Policy }>(
        'GET',
        '/operator/v1/security/policy',
        op,
      );
      restore = { kind: 'ours', settings: adminSettings(applied) };
      window = {
        projectId,
        before: new Set(earlier.map((scan) => scan.id)),
        settings: restore.settings,
        canceled: new Set(),
        reported: new Set(),
      };
      d.log('Policy set to public for this run.');
    }

    const code = await d.deploy(d.slug);
    d.signal?.throwIfAborted();
    if (code !== 0) {
      throw new SmokeError(`void deploy exited with code ${code}.`);
    }
    const waitMinutes = (before.limits?.timeoutMinutes ?? 60) * 2 + 15;
    const scan = await waitForScan(d, projectId, d.now() + waitMinutes * 60_000, window);
    if (scan.status !== 'succeeded') {
      await logScanFailure(d, projectId, scan);
      throw new SmokeError(
        `Scan ${scan.id} ended ${scan.status}${scan.statusReason ? `:${scan.statusReason}` : ''}.`,
      );
    }
    const { findings } = await d.api.call<{ findings: Array<Finding> }>(
      'GET',
      `/projects/${encodeURIComponent(projectId)}/security/findings?state=open&limit=100`,
      user,
    );
    const hit = findings.find((finding) => finding.file?.endsWith(PLANTED_FILE));
    if (!hit) {
      throw new SmokeError(`Scan ${scan.id} has no open finding in ${PLANTED_FILE}.`);
    }
    d.log(`Finding ${hit.id}: severity ${hit.severity ?? 'none'}, verdict ${hit.verdict}.`);
    ok = true;
  } catch (error) {
    d.log(`Security smoke failed: ${d.signal?.aborted ? 'stopped by a signal' : describe(error)}`);
  }
  return (await cleanUp(d, createTried ? (projectId ?? null) : undefined, restore, window)) && ok
    ? 0
    : 1;
}

const describeScan = (scan: PlatformScan) =>
  `Scan ${scan.id} of project ${scan.project} (${scan.trigger}, ${scan.model ?? 'no model yet'})`;

/** Cleanup passes no signal: it must run after a stop too. */
async function listPlatformScans(d: SmokeDeps, signal: AbortSignal | undefined) {
  const { scans } = await d.api.call<{ scans: Array<PlatformScan> }>('GET', ALL_SCANS, {
    operator: true,
    signal,
  });
  return scans;
}

/**
 * The waiting or running scans of other projects that exist only because this run turned
 * the policy on (see `POLICY_TRIGGERS`). Names any other running scan once.
 */
async function findWindowScans(
  d: SmokeDeps,
  w: Window,
  signal: AbortSignal | undefined,
): Promise<Array<PlatformScan>> {
  const others = (await listPlatformScans(d, signal)).filter(
    (scan) =>
      WAITING.has(scan.status) && scan.projectId !== w.projectId && !w.canceled.has(scan.id),
  );
  const extra = others.filter(
    (scan) => !w.before.has(scan.id) && POLICY_TRIGGERS.has(scan.trigger),
  );
  for (const scan of others) {
    if (scan.status === 'running' && !extra.includes(scan) && !w.reported.has(scan.id)) {
      w.reported.add(scan.id);
      d.log(`${describeScan(scan)} is running; this run's scan may wait for it.`);
    }
  }
  return extra;
}

/**
 * While the run's own scan waits: cancels the scans this run caused, only while the policy
 * still has the settings this run applied. After anyone else changes it, the scans may be
 * wanted.
 */
async function stopWindowScans(d: SmokeDeps, w: Window) {
  const extra = await findWindowScans(d, w, d.signal);
  if (extra.length === 0) {
    return;
  }
  const { policy } = await d.api.call<{ policy: Policy }>('GET', '/operator/v1/security/policy', {
    operator: true,
    signal: d.signal,
  });
  if (policy.mode === 'public' && adminSettings(policy) === w.settings) {
    await cancelScans(d, w, extra, d.signal);
  }
}

/** Resolves to the scans it could not cancel. A scan that has ended counts as done. */
async function cancelScans(
  d: SmokeDeps,
  w: Window,
  scans: ReadonlyArray<PlatformScan>,
  signal: AbortSignal | undefined,
): Promise<Array<string>> {
  const failed: Array<string> = [];
  for (const scan of scans) {
    try {
      await d.api.call(
        'POST',
        `/operator/v1/security/scans/${encodeURIComponent(scan.id)}/cancel`,
        { operator: true, signal, body: {} },
      );
      d.log(`Canceled ${describeScan(scan)}: it exists only because this run turned scanning on.`);
    } catch (error) {
      // 404 or 409: the scan or its project is already gone, or the scan has ended.
      if (!(error instanceof ApiError) || (error.status !== 404 && error.status !== 409)) {
        d.log(`Could not cancel scan ${scan.id}: ${describe(error)}`);
        failed.push(scan.id);
        continue;
      }
    }
    w.canceled.add(scan.id);
  }
  return failed;
}

async function logScanFailure(d: SmokeDeps, projectId: string, scan: Scan) {
  try {
    const project = encodeURIComponent(projectId);
    const { scans } = await d.api.call<{
      scans: Array<Scan & { modelCalls: number; filesScanned: number; meteredUsd: number | null }>;
    }>('GET', `/operator/v1/security/scans?project=${project}&limit=10`, {
      operator: true,
      signal: d.signal,
    });
    const details = scans?.find((entry) => entry.id === scan.id);
    if (details) {
      d.log(
        `Scan used ${details.modelCalls} model calls across ${details.filesScanned} files, costing $${details.meteredUsd ?? 'unknown'}.`,
      );
    }
    const { findings } = await d.api.call<{ findings: Array<Finding> }>(
      'GET',
      `/projects/${project}/security/findings?state=open&limit=100`,
      { signal: d.signal },
    );
    const hit = findings.find((finding) => finding.file?.endsWith(PLANTED_FILE));
    d.log(`Expected finding: ${hit?.verdict ?? 'missing'}.`);
  } catch (error) {
    d.log(`Could not read scan diagnostics: ${describe(error)}`);
  }
}

async function waitForScan(
  d: SmokeDeps,
  projectId: string,
  deadline: number,
  window: Window | undefined,
): Promise<Scan> {
  let last = '';
  for (;;) {
    const { scans } = await d.api.call<{ scans: Array<Scan> }>(
      'GET',
      `/projects/${encodeURIComponent(projectId)}/security/scans?limit=10`,
      { signal: d.signal },
    );
    const scan = scans
      .filter((entry) => entry.trigger === 'deploy')
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
    if (scan && `${scan.id} ${scan.status}` !== last) {
      last = `${scan.id} ${scan.status}`;
      d.log(`Scan ${scan.id}: ${scan.status}.`);
    }
    if (scan && !WAITING.has(scan.status)) {
      return scan;
    }
    if (d.now() >= deadline) {
      throw new SmokeError(`No finished deploy scan before the deadline (${last || 'no scan'}).`);
    }
    // Until the run's own scan starts, nothing it caused may take its slot.
    if (window && scan?.status !== 'running') {
      try {
        await stopWindowScans(d, window);
      } catch (error) {
        d.signal?.throwIfAborted();
        d.log(`Could not check other scans: ${describe(error)}`);
      }
    }
    await d.sleep(POLL_MS);
  }
}

/**
 * Each step runs even when an earlier one fails, with no abort signal. `projectId` is null
 * when the create call failed (the server may still have made the project), undefined when
 * it was never tried. Resolves to false when a step failed.
 *
 * The policy goes Off first, so no other deploy gets a scan while the project is deleted.
 * Off cancels queued scans only, so the scans this run caused are picked before it and
 * canceled after it, only when this run set it Off: someone who changed the policy may want
 * them, and a scan someone starts after Off is not this run's.
 */
async function cleanUp(
  d: SmokeDeps,
  projectId: string | null | undefined,
  restore: Restore,
  window: Window | undefined,
) {
  const manual: Array<string> = [];
  let off = false;
  let picked: Array<PlatformScan> | null = null;
  if (window) {
    try {
      picked = await findWindowScans(d, window, undefined);
    } catch (error) {
      d.log(`Cleanup: ${describe(error)}`);
    }
  }
  if (restore.kind !== 'none') {
    try {
      const result = await restorePolicy(d, restore.kind === 'ours' ? restore.settings : undefined);
      off = result === 'turned_off';
      if (result === 'unsure') {
        manual.push('void platform security policy disabled (only if this run turned it on)');
      }
    } catch (error) {
      d.log(`Cleanup: ${describe(error)}`);
      manual.push('void platform security policy disabled');
      if (window) {
        manual.push('cancel the running scans this run caused (void platform security scans)');
      }
    }
  }
  if (window && off) {
    if (picked === null) {
      manual.push('cancel the running scans this run caused (void platform security scans)');
    } else {
      for (const id of await cancelScans(d, window, picked, undefined)) {
        manual.push(`void platform security cancel ${id}`);
      }
    }
  }
  if (projectId !== undefined) {
    try {
      const id =
        projectId ??
        (
          await d.api.call<{ project: { id: string } | null }>(
            'GET',
            `/projects/resolve?slug=${encodeURIComponent(d.slug)}`,
          )
        ).project?.id;
      if (id) {
        await d.api.call('DELETE', `/projects/${encodeURIComponent(id)}`);
        d.log(`Deleted project ${d.slug}.`);
      }
    } catch (error) {
      d.log(`Cleanup: ${describe(error)}`);
      manual.push(`void project delete ${d.slug} --force`);
    }
  }
  try {
    await d.api.logout();
  } catch (error) {
    d.log(`Cleanup: ${describe(error)}`);
    manual.push('the operator session ends on its own within an hour');
  }
  if (manual.length > 0) {
    d.log(`Manual cleanup needed on ${d.origin}: ${manual.join('; ')}`);
  }
  return manual.length === 0;
}

/**
 * Turns the policy back Off, only while its admin settings are still the ones this run
 * applied. With no `settings` (the apply call failed) it changes nothing and resolves to
 * `unsure` when the policy is public, so the caller prints the manual step. `turned_off`: this
 * run set it Off. `off`: someone else already did. `left`: someone else changed the policy, so
 * it stays as they set it.
 */
async function restorePolicy(
  d: SmokeDeps,
  settings: string | undefined,
): Promise<'turned_off' | 'off' | 'left' | 'unsure'> {
  const op = { operator: true };
  for (let attempt = 0; ; attempt++) {
    const { policy } = await d.api.call<{ policy: Policy }>(
      'GET',
      '/operator/v1/security/policy',
      op,
    );
    if (policy.mode !== 'public') {
      if (policy.mode === 'disabled') {
        d.log('Policy is already Off.');
        return 'off';
      }
      d.log(`Policy is now ${policy.mode}; someone changed it, so it is left as is.`);
      return 'left';
    }
    if (settings === undefined) {
      d.log('Policy is public, but this run cannot tell whether it set that.');
      return 'unsure';
    }
    if (adminSettings(policy) !== settings) {
      d.log('Policy settings changed during the run, so it is left as is.');
      return 'left';
    }
    try {
      // The revision just inspected: a change since then fails with revision_conflict,
      // and the retry checks the settings again.
      await d.api.call('POST', '/operator/v1/security/policy', {
        ...op,
        body: { mode: 'disabled', expectedRevision: policy.revision },
      });
      d.log('Policy set back to Off.');
      return 'turned_off';
    } catch (error) {
      if (attempt > 0 || !(error instanceof ApiError) || error.code !== 'revision_conflict') {
        throw error;
      }
    }
  }
}
