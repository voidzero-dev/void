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
 * The mode this run turns on when the policy is Off: only projects with the rule `always`
 * are scanned at deploy, so the run does not scan every public project on the platform.
 */
const RUN_MODE = 'selected';
/**
 * Scans the platform starts on its own while the policy is on. Under `RUN_MODE` they belong
 * to other projects with the rule `always`. Made while this run had the policy on, they exist
 * because of the run, and one running on the default `@cf` model holds the only slot for that
 * model, so the run's own scan waits for it. Scans someone asked for are never canceled: gate
 * (the run leaves the gate off, so only someone turning it on starts one), rescan, local and
 * backfill, and fallback, which can follow a gate scan or a rescan.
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
type Finding = {
  id: string;
  severity: string | null;
  verdict: string;
  state?: string;
  file?: string | null;
  line?: number | null;
  title?: string;
};
type PlatformScan = Scan & { projectId: string; project: string; model: string | null };
/** The open findings, or how reading them failed (`HTTP 503`, `a network error`). */
type Findings = Array<Finding> | { failed: string };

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
        { ...op, body: { mode: RUN_MODE, dryRun: true } },
      );
      restore = { kind: 'unsure' };
      // Leaving Off runs the entitlement probe and sets up the scanner: minutes long.
      await d.api.call('POST', '/operator/v1/security/policy', {
        ...op,
        body: { mode: RUN_MODE, expectedRevision: preview.expectedRevision },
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
      d.log(
        `Policy set to ${RUN_MODE} for this run: only projects with the rule always are scanned.`,
      );
    }

    const code = await d.deploy(d.slug);
    d.signal?.throwIfAborted();
    if (code !== 0) {
      throw new SmokeError(`void deploy exited with code ${code}.`);
    }
    const waitMinutes = (before.limits?.timeoutMinutes ?? 60) * 2 + 15;
    const watch: Watch = { input: 'unknown' };
    let scan: Scan;
    try {
      scan = await waitForScan(d, projectId, d.now() + waitMinutes * 60_000, window, watch);
    } catch (error) {
      if (watch.scan && !d.signal?.aborted) {
        await diagnose(d, projectId, watch.scan);
      }
      throw error;
    }
    if (watch.doomed) {
      // Waiting longer only spends model calls: the scan cannot name the planted file.
      await cancelOwnScan(d, scan);
      const causes = await diagnose(d, projectId, scan, { detail: watch.doomed });
      throw new SmokeError(
        withCause(
          `Scan ${scan.id} cannot report the planted bug: its input has no ${PLANTED_FILE}.`,
          causes,
        ),
      );
    }
    if (scan.status !== 'succeeded') {
      const causes = await diagnose(d, projectId, scan);
      throw new SmokeError(withCause(`Scan ${scan.id} ended ${statusText(scan)}.`, causes));
    }
    let findings: Array<Finding>;
    try {
      findings = await openFindings(d, projectId);
    } catch (error) {
      // The block still prints, with the findings unknown, before cleanup deletes the project.
      await diagnose(d, projectId, scan, { findings: { failed: readFailure(d, error) } });
      throw error;
    }
    const hit = findings.find((finding) => finding.file?.endsWith(PLANTED_FILE));
    if (!hit) {
      const causes = await diagnose(d, projectId, scan, { findings });
      throw new SmokeError(
        withCause(`Scan ${scan.id} has no open finding in ${PLANTED_FILE}.`, causes),
      );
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
 * still has the mode and settings this run applied. After anyone else changes it, the scans
 * may be wanted.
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
  if (policy.mode === RUN_MODE && adminSettings(policy) === w.settings) {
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

// --- Diagnosis: what the log says when a scan fails or misses the planted bug ---

/** `GET /operator/v1/security/scans/:id`: the row, its runner sessions and its input files. */
type ScanDetail = {
  scan: Scan & {
    errorClass?: string | null;
    refusalCategory?: string | null;
    coverageNotes?: Array<string>;
    coverageLabel?: string | null;
    tier?: string | null;
    filesScanned?: number;
    model?: string | null;
    engine?: string | null;
    modelCalls?: number;
    tokensIn?: number;
    tokensOut?: number;
    meteredUsd?: number | null;
  };
  runner: {
    engineVersion: string | null;
    message: string | null;
    sessions: Array<{
      phase: string;
      index: number;
      outcome: string;
      detail: string | null;
      turns: number;
      modelCalls: number;
    }>;
  } | null;
  input: { full: boolean; files: Array<string>; total: number } | null;
  /** Raw output parts the API could not read from R2: `null` above, but maybe stored. */
  unreadable?: Array<'runner' | 'input'>;
  /** How long the scanner container took to start (missing on an older API). */
  containerStart?: { ms: number; starts: number } | null;
  /** The API has no detail route yet (an older Worker during a rollout). */
  older?: true;
  /** How the detail read failed (`HTTP 500`, `a network error`): the operator list row only. */
  failed?: string;
};

/** `input`: whether the running scan's input files were checked for the planted file. */
type Watch = { scan?: Scan; input: 'unknown' | 'checked'; doomed?: ScanDetail };

/** Statuses the scan runner ends in; its `status.json` lands in R2 just after the row. */
const RUNNER_ENDED = new Set(['succeeded', 'incomplete', 'failed', 'refused', 'timed_out']);
const RAW_OUTPUT_WAIT_MS = 10_000;
/** Where built modules without a source map go in the scan input (`input/t2.ts`). */
const BUILT_PREFIX = '_worker/';
const NO_SOURCE_MAPS = 'no-source-maps';

/** The scan's `statusReason` → what it means. */
const STATUS_REASON_CAUSES = new Map([
  ['turn_cap', 'A session used all its turns (turn_cap).'],
  [
    'call_cap',
    'The scan used up its model-call limit (call_cap, policy limits.modelCallsPerScan).',
  ],
  ['token_cap', 'The scan used up its token limit (token_cap).'],
  ['spend_cap', 'The scan hit its spend limit (spend_cap, policy limits.maxScanUsd).'],
  ['budget', 'The project or platform budget stopped the scan (budget).'],
  ['wall_clock', 'The scan ran past the policy timeout (wall_clock, limits.timeoutMinutes).'],
  ['hard_cap', 'The scan controller stopped the scan at its hard time limit (hard_cap).'],
  ['credits', 'The model credits ran out (credits).'],
]);

/** A runner session's `outcome` other than a report or bad output → what happened. */
const SESSION_CAUSES = new Map([
  ['stopped', 'was stopped by a limit'],
  ['refused', 'was refused by the model'],
  ['infrastructure', 'failed on infrastructure'],
  ['credits', 'ran out of model credits'],
  ['aborted', 'was cut off at the scan time limit'],
]);

const statusText = (scan: Pick<Scan, 'status' | 'statusReason'>) =>
  `${scan.status}${scan.statusReason ? `:${scan.statusReason}` : ''}`;

/** The first likely cause, added to the failure line. */
const withCause = (message: string, causes: ReadonlyArray<string>) =>
  causes.length > 0 ? `${message} Likely cause: ${causes[0]}` : message;

/** One printable line of API or model text: no control characters, at most `max` long. */
function clean(value: unknown, max = 160): string {
  let out = '';
  for (const char of String(value ?? '').slice(0, max)) {
    const code = char.charCodeAt(0);
    out += code < 0x20 || code === 0x7f ? ' ' : char;
  }
  return out;
}

function openFindings(d: SmokeDeps, projectId: string) {
  return d.api
    .call<{ findings: Array<Finding> }>(
      'GET',
      `/projects/${encodeURIComponent(projectId)}/security/findings?state=open&limit=100`,
      { signal: d.signal },
    )
    .then((result) => {
      const findings = result.findings ?? [];
      if (!Array.isArray(findings)) {
        throw new Error('the findings answer has no findings list');
      }
      return findings;
    });
}

/**
 * The scan detail. An older API has no detail route, and the route can fail: then the operator
 * list row only, so the diagnosis still prints the row and the findings.
 * `runnerWait`: the scan has ended, so its runner sessions are read once more if not there yet.
 */
async function readScanDetail(
  d: SmokeDeps,
  projectId: string,
  scan: Scan,
  runnerWait: boolean,
): Promise<ScanDetail> {
  const op = { operator: true, signal: d.signal };
  const path = `/operator/v1/security/scans/${encodeURIComponent(scan.id)}`;
  let first: ScanDetail | undefined;
  let failed: string | undefined;
  try {
    first = await d.api.call<ScanDetail>('GET', path, op);
    if (!runnerWait || first.runner !== null || !RUNNER_ENDED.has(first.scan.status)) {
      return first;
    }
    await d.sleep(RAW_OUTPUT_WAIT_MS);
    return await d.api.call<ScanDetail>('GET', path, op);
  } catch (error) {
    // A stopped run stops here. A failed or timed-out read still gives the row and findings.
    d.signal?.throwIfAborted();
    if (!(error instanceof ApiError || error instanceof SmokeError)) {
      throw error;
    }
    if (first) {
      // The read once more failed: the first answer is still the best known.
      return first;
    }
    if (error instanceof SmokeError) {
      failed = 'a network error';
    } else if (error.status !== 404) {
      failed = `HTTP ${error.status}`;
    }
  }
  let row: ScanDetail['scan'] = scan;
  try {
    const { scans } = await d.api.call<{ scans: Array<ScanDetail['scan']> }>(
      'GET',
      `/operator/v1/security/scans?project=${encodeURIComponent(projectId)}&limit=10`,
      op,
    );
    row = scans?.find((entry) => entry.id === scan.id) ?? scan;
  } catch (error) {
    // The list read failed too: the row the wait saw last, and the detail read's own failure.
    d.signal?.throwIfAborted();
    if (!(error instanceof ApiError || error instanceof SmokeError)) {
      throw error;
    }
  }
  return failed === undefined
    ? { scan: row, runner: null, input: null, older: true }
    : { scan: row, runner: null, input: null, failed };
}

/** `true`: the whole input is known and holds no planted file. */
function inputLacksPlanted(input: ScanDetail['input']): boolean {
  return (
    input !== null &&
    input.full &&
    input.files.length === input.total &&
    !input.files.some((file) => file.endsWith(PLANTED_FILE))
  );
}

/**
 * While the scan runs, once its input is built: whether that input can hold the planted
 * file. Resolves to `true` (and sets `watch.doomed`) when it cannot.
 */
async function checkInput(
  d: SmokeDeps,
  projectId: string,
  scan: Scan,
  watch: Watch,
): Promise<boolean> {
  if (watch.input === 'checked') {
    return false;
  }
  try {
    const detail = await readScanDetail(d, projectId, scan, false);
    if (detail.failed !== undefined) {
      d.log(`Could not read scan ${scan.id}: the scan detail read failed with ${detail.failed}.`);
      watch.input = 'checked';
    } else if (detail.older) {
      watch.input = 'checked';
    } else if (detail.input !== null && (detail.scan.tier ?? null) !== null) {
      // scope.json lands in R2 before the row gets its tier and coverage notes, so the
      // input is final (and its notes known) only once the row has its tier.
      watch.input = 'checked';
      if (inputLacksPlanted(detail.input)) {
        watch.doomed = detail;
        return true;
      }
    }
  } catch (error) {
    d.signal?.throwIfAborted();
    d.log(`Could not read scan ${scan.id}: ${describe(error)}`);
    watch.input = 'checked';
  }
  return false;
}

async function cancelOwnScan(d: SmokeDeps, scan: Scan) {
  try {
    await d.api.call('POST', `/operator/v1/security/scans/${encodeURIComponent(scan.id)}/cancel`, {
      operator: true,
      signal: d.signal,
      body: {},
    });
    d.log(`Canceled scan ${scan.id}: it cannot report the planted bug.`);
  } catch (error) {
    // 404 or 409: it has ended or is gone. Deleting the project ends it anyway.
    if (!(error instanceof ApiError) || (error.status !== 404 && error.status !== 409)) {
      d.log(`Could not cancel scan ${scan.id}: ${describe(error)}`);
    }
  }
}

/** The planted file's name without its folder and extension: `search`. */
const PLANTED_STEM = PLANTED_FILE.slice(PLANTED_FILE.lastIndexOf('/') + 1).split('.')[0];

/** A bundled file named after the planted route, such as `_worker/assets/search-BUBs8gKZ.js`. */
function bundledPlanted(file: string | null | undefined): boolean {
  if (!file || file.endsWith(PLANTED_FILE)) {
    return false;
  }
  const name = file.slice(file.lastIndexOf('/') + 1);
  return name.startsWith(`${PLANTED_STEM}-`) || name.startsWith(`${PLANTED_STEM}.`);
}

/** Plain-language causes, the most specific first. A small fixed mapping of known signals. */
function likelyCauses(detail: ScanDetail, read: Findings): Array<string> {
  const { scan, runner, input } = detail;
  const notes = scan.coverageNotes ?? [];
  const causes: Array<string> = [];
  const findings = Array.isArray(read) ? read : [];
  const hit = findings.find((finding) => finding.file?.endsWith(PLANTED_FILE));
  // A listed file proves presence; only a complete, readable list proves absence.
  const planted: 'present' | 'absent' | 'unknown' = input?.files.some((file) =>
    file.endsWith(PLANTED_FILE),
  )
    ? 'present'
    : input !== null && input.files.length === input.total
      ? 'absent'
      : 'unknown';

  if (notes.includes(NO_SOURCE_MAPS) && planted !== 'present' && !hit) {
    const bundled = [
      ...(input?.files ?? []),
      ...findings.flatMap((finding) => (finding.file ? [finding.file] : [])),
    ].filter((file) => file.startsWith(BUILT_PREFIX));
    const examples = [...new Set(bundled)].sort((a, b) =>
      bundledPlanted(a) === bundledPlanted(b) ? 0 : bundledPlanted(a) ? -1 : 1,
    );
    const seen = examples.length > 0 ? ` (e.g. ${examples.slice(0, 3).join(', ')})` : '';
    // The scanner adds the note when at least one module has no usable map.
    causes.push(
      planted === 'absent'
        ? `At least one Worker module had no source map (coverage note ${NO_SOURCE_MAPS}) and the scan input had no ${PLANTED_FILE}, so the scan saw the planted route only as bundled code${seen}. Check that the Worker build emits .map modules and an original sources file beside the Worker directory, which the CLI uploads with them.`
        : `At least one Worker module had no source map (coverage note ${NO_SOURCE_MAPS})${seen}. Whether the scan input had ${PLANTED_FILE} is unknown, because its file list was unreadable or partial.`,
    );
  } else if (planted === 'absent' && input !== null) {
    causes.push(`The scan input (${input.total} files) had no ${PLANTED_FILE}.`);
  }
  for (const finding of findings) {
    if (bundledPlanted(finding.file)) {
      causes.push(
        `Finding ${finding.id} in ${clean(finding.file)} may be the planted bug, reported under a bundled file name instead of ${PLANTED_FILE}.`,
      );
    }
  }
  if (hit && scan.status !== 'succeeded') {
    causes.push(
      `The scan reported the planted bug (${hit.id}, ${hit.verdict}) but ended ${statusText(scan)}.`,
    );
  }

  const reason = scan.statusReason ?? '';
  const limit = STATUS_REASON_CAUSES.get(reason);
  let sessionCause = false;
  for (const session of runner?.sessions ?? []) {
    const name = `The ${session.phase} session ${session.index}`;
    const why = session.detail ? ` (${clean(session.detail, 80)})` : '';
    if (session.outcome === 'bad_output') {
      sessionCause = true;
      causes.push(
        session.phase === 'verify'
          ? `${name} returned bad output${why}: its candidate stayed a lead, which made the scan incomplete, and an incomplete scan stores confirmed findings only.`
          : `${name} returned bad output${why}, so its report was not used.`,
      );
    } else if (SESSION_CAUSES.has(session.outcome)) {
      if (session.outcome === 'stopped' && limit && !causes.includes(limit)) {
        // The scan's reason names the policy limit; the session detail only the engine's.
        causes.push(limit);
      }
      sessionCause = true;
      causes.push(`${name} ${SESSION_CAUSES.get(session.outcome)}${why}.`);
    }
  }

  if (scan.status === 'incomplete' && reason === 'run_incomplete' && !sessionCause) {
    causes.push(
      runner
        ? 'Every session sent a report, so the hunt marked its own run incomplete, or the findings did not fit one report.'
        : 'The scan ended run_incomplete, and no runner sessions are available to say which session.',
    );
  } else if (limit && !sessionCause) {
    causes.push(limit);
  } else if (scan.status === 'failed' && START_CAUSES.has(scan.errorClass ?? '')) {
    causes.push(`${START_CAUSES.get(scan.errorClass ?? '')} (${scan.errorClass}).`);
  } else if (scan.status === 'failed' && reason === 'infrastructure') {
    const message = runner?.message ? `: ${clean(runner.message)}` : '';
    causes.push(
      `The scanner failed on infrastructure (${scan.errorClass ?? 'no error class'}${message}).`,
    );
  } else if (scan.status === 'failed' && reason === 'bad_output' && !sessionCause) {
    causes.push(`The runner's output was unusable (${scan.errorClass ?? 'no error class'}).`);
  } else if (scan.status === 'refused' && !sessionCause) {
    causes.push(`The model refused the scan (${scan.refusalCategory ?? 'no category'}).`);
  } else if (['skipped', 'canceled', 'superseded'].includes(scan.status)) {
    causes.push(`The scan was ${statusText(scan)} before it reported.`);
  }

  if (causes.length === 0 && scan.status === 'succeeded' && !hit) {
    causes.push(
      !Array.isArray(read)
        ? `The scan succeeded, but the findings read failed with ${read.failed}, so it is unknown whether it reported the planted bug.`
        : planted === 'present'
          ? `${PLANTED_FILE} was in the input and the scan succeeded, so the model missed the planted bug.`
          : `The scan succeeded without a finding in ${PLANTED_FILE}.`,
    );
  }
  return causes;
}

/** The controller's error classes for a scanner container that did not start. */
const START_CAUSES = new Map([
  ['container_start_timeout', 'The scanner container did not start within 120 s'],
  ['container_start_failed', 'The scanner container stopped while starting'],
]);

/** Diagnosis lines for one scan. */
function diagnosisLines(
  detail: ScanDetail,
  findings: Findings,
  causes: ReadonlyArray<string>,
): Array<string> {
  const { scan, runner, input } = detail;
  const notes = scan.coverageNotes;
  const unreadable = detail.unreadable ?? [];
  const lines = [
    `Diagnosis for scan ${scan.id}:`,
    `  status: ${statusText(scan)}, error class ${scan.errorClass ?? 'none'}`,
    `  engine: ${scan.engine ?? 'unknown'}${runner?.engineVersion ? ` (${runner.engineVersion})` : ''}, model ${scan.model ?? 'unknown'}, tier ${scan.tier ?? 'unknown'}${scan.coverageLabel ? ` (${scan.coverageLabel})` : ''}`,
    `  files scanned: ${scan.filesScanned ?? 'unknown'}${
      input
        ? `; input ${input.total} files: ${input.files
            .slice(0, 10)
            .map((file) => clean(file))
            .join(', ')}${input.total > 10 ? ', ...' : ''}`
        : unreadable.includes('input')
          ? '; input files unknown (the API could not read them)'
          : ''
    }`,
    `  model calls: ${scan.modelCalls ?? 'unknown'}, tokens ${scan.tokensIn ?? '?'} in / ${scan.tokensOut ?? '?'} out, cost $${scan.meteredUsd ?? 'unknown'}`,
    `  coverage notes: ${notes === undefined ? 'unknown' : notes.length > 0 ? notes.map((note) => clean(note)).join(', ') : 'none'}`,
  ];
  const start = detail.containerStart;
  if (start) {
    lines.push(
      `  container start: ${Math.round(start.ms / 100) / 10} s, ${start.starts} start${start.starts === 1 ? '' : 's'}`,
    );
  }
  if (runner?.message) {
    lines.push(`  runner message: ${clean(runner.message)}`);
  }
  if (runner === null) {
    lines.push(
      `  sessions: unknown (${
        detail.failed !== undefined
          ? `the scan detail read failed with ${detail.failed}`
          : detail.older
            ? 'this API has no scan detail route yet'
            : unreadable.includes('runner')
              ? 'the API could not read the runner status'
              : 'no runner status for this scan'
      })`,
    );
  } else {
    lines.push(`  sessions (${runner.sessions.length}):`);
    for (const session of runner.sessions) {
      lines.push(
        `    ${session.phase} ${session.index}: ${session.outcome}${session.detail ? ` (${clean(session.detail, 80)})` : ''}, ${session.turns} turns, ${session.modelCalls} model calls`,
      );
    }
  }
  if (Array.isArray(findings)) {
    lines.push(`  findings (${findings.length} open):`);
    for (const finding of findings) {
      const at = finding.file
        ? `${clean(finding.file)}${finding.line ? `:${finding.line}` : ''}`
        : 'no file';
      lines.push(
        `    ${clean(finding.id, 20)} ${at}, ${finding.severity ?? 'no severity'}, ${finding.verdict}, ${finding.state ?? 'open'}: ${clean(finding.title ?? '')}`,
      );
    }
  } else {
    lines.push(`  findings: unknown (read failed: ${findings.failed})`);
  }
  lines.push('  likely cause:');
  for (const cause of causes.length > 0 ? causes : ['none of the known signals matched']) {
    lines.push(`    - ${cause}`);
  }
  return lines;
}

/** How a diagnosis read failed: `HTTP 503` or `a network error`. A stopped run stops here. */
function readFailure(d: SmokeDeps, error: unknown): string {
  d.signal?.throwIfAborted();
  if (error instanceof ApiError) {
    return `HTTP ${error.status}`;
  }
  // createApi throws a SmokeError only when fetch rejects, a timeout included.
  return error instanceof SmokeError
    ? 'a network error'
    : `an error (${clean(describe(error), 80)})`;
}

/**
 * Prints the diagnosis block of the run's scan before cleanup deletes the project, and
 * with it the evidence. The scan detail and the findings are read apart, so either one
 * still prints when the other read fails. Resolves to the likely causes.
 */
async function diagnose(
  d: SmokeDeps,
  projectId: string,
  scan: Scan,
  known: { detail?: ScanDetail; findings?: Findings } = {},
): Promise<Array<string>> {
  let detail = known.detail;
  if (!detail) {
    try {
      detail = await readScanDetail(d, projectId, scan, true);
    } catch (error) {
      // An unexpected answer shape: the row the wait saw last.
      detail = { scan, runner: null, input: null, failed: readFailure(d, error) };
    }
  }
  let findings: Findings | undefined = known.findings;
  if (!findings) {
    try {
      findings = await openFindings(d, projectId);
    } catch (error) {
      findings = { failed: readFailure(d, error) };
    }
  }
  try {
    const causes = likelyCauses(detail, findings);
    for (const line of diagnosisLines(detail, findings, causes)) {
      d.log(line);
    }
    return causes;
  } catch (error) {
    // An answer of an unexpected shape: the caller's own failure line still prints.
    d.log(`Could not read scan diagnostics: ${describe(error)}`);
    return [];
  }
}

/**
 * Waits for the run's deploy scan to end. `watch` keeps the last scan seen, for the diagnosis
 * after a deadline, and `doomed` when the running scan's input cannot hold the planted file:
 * then it returns at once.
 */
async function waitForScan(
  d: SmokeDeps,
  projectId: string,
  deadline: number,
  window: Window | undefined,
  watch: Watch,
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
    watch.scan = scan ?? watch.scan;
    if (scan && !WAITING.has(scan.status)) {
      return scan;
    }
    if (scan?.status === 'running' && (await checkInput(d, projectId, scan, watch))) {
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
 * Turns the policy back Off, only while its mode and admin settings are still the ones this
 * run applied. With no `settings` (the apply call failed) it changes nothing and resolves to
 * `unsure` when the mode is `RUN_MODE`, so the caller prints the manual step. `turned_off`: this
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
    if (policy.mode !== RUN_MODE) {
      if (policy.mode === 'disabled') {
        d.log('Policy is already Off.');
        return 'off';
      }
      d.log(`Policy is now ${policy.mode}; someone changed it, so it is left as is.`);
      return 'left';
    }
    if (settings === undefined) {
      d.log(`Policy is ${RUN_MODE}, but this run cannot tell whether it set that.`);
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
