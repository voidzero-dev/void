import { stripVTControlCharacters } from 'node:util';
import {
  DEPLOY_POST_ATTEMPTS,
  isCliOutdatedError,
  isHeadersTimeoutError,
  parsePlatformErrorBody,
  PlatformApiError,
} from './client.ts';
import { DEPLOY_LOG_SUMMARY_HEADING } from './log-summary.ts';
import { highlightCommands, pc } from './output.ts';
import { platformErrorMessage } from './platform-errors.ts';

const BODY_SNIPPET_MAX = 200;

function trimSnippet(body: string): string {
  const collapsed = body.replaceAll(/\s+/g, ' ').trim();
  if (collapsed.length <= BODY_SNIPPET_MAX) {
    return collapsed;
  }
  return `${collapsed.slice(0, BODY_SNIPPET_MAX)}...`;
}

function appendDeploymentLine(message: string, deploymentId: string | null): string {
  return deploymentId ? `${message}\nDeployment: ${deploymentId}` : message;
}

function appendLogLine(message: string, logPath: string | null | undefined): string {
  return logPath ? `${message}\nDetailed log: ${logPath}` : message;
}

function appendTrailingLines(
  message: string,
  deploymentId: string | null,
  logPath: string | null | undefined,
): string {
  return appendLogLine(appendDeploymentLine(message, deploymentId), logPath);
}

/**
 * Describe the deepest `cause` of an error in one short line, e.g.
 * `getaddrinfo ENOTFOUND api.example.com` under `fetch failed`.
 */
function describeRootCause(err: Error): string | null {
  let root: unknown = err;
  for (let depth = 0; depth < 6; depth++) {
    const cause = (root as { cause?: unknown }).cause;
    if (cause === null || typeof cause !== 'object') {
      break;
    }
    root = cause;
  }
  if (root === err) {
    return null;
  }
  const { code, message } = root as { code?: unknown; message?: unknown };
  const text = typeof message === 'string' ? message.trim() : '';
  const codeText = typeof code === 'string' ? code : '';
  if (!text) {
    return codeText || null;
  }
  return codeText && !text.includes(codeText) ? `${codeText}: ${text}` : text;
}

/**
 * What the platform was doing at each deploy step, to finish "Deploy failed
 * while …". The keys are the `step` values the platform sends with `error`.
 */
const STEP_ACTIVITIES = new Map([
  ['authorization', 'checking access'],
  ['parsing', 'reading the deploy'],
  ['validating', 'validating the deploy'],
  ['upload_urls', 'preparing the asset upload'],
  ['worker_upload_urls', 'preparing the Worker upload'],
  ['asset_upload', 'publishing assets'],
  ['asset_verify', 'verifying uploaded assets'],
  ['copy', 'copying assets'],
  ['kv_put', 'publishing routes'],
  ['provisioning', 'provisioning resources'],
  ['readiness', 'checking that the new Worker starts'],
  ['migration', 'running migrations'],
  ['worker_upload', 'uploading the Worker to Cloudflare'],
  ['sandbox_container', 'starting the sandbox container'],
  ['queue_setup', 'configuring queues'],
  ['cron_setup', 'configuring cron triggers'],
  ['cache_clear', 'clearing the page cache'],
  ['prerender', 'prerendering pages'],
  ['durable_objects', 'updating Durable Objects'],
  ['cutover_intent', 'switching traffic to the new deployment'],
  ['routing_switch', 'switching traffic to the new deployment'],
  ['db_finalize', 'recording the deployment'],
  ['finalize', 'finalizing the deploy'],
  ['recovery', 'recovering an interrupted deploy'],
]);

/** What the platform is doing at `step`, e.g. "uploading the Worker", if this CLI knows the step. */
export function describeDeployStep(step: string): string | undefined {
  return STEP_ACTIVITIES.get(step);
}

/** The line that replaces the spinner when the platform reports a failure. */
export function deployFailureHeadline(step: string | undefined): string {
  if (step === 'canceled') {
    return 'Deploy was canceled';
  }
  if (!step) {
    return 'Deploy failed';
  }
  // A step added to the platform after this CLI was released.
  const activity = STEP_ACTIVITIES.get(step);
  return activity ? `Deploy failed while ${activity}` : `Deploy failed (${step})`;
}

/** The lines of a deploy failure that label a detail, such as `Deployment: dpl_…`. */
const FAILURE_LABEL = /^(Caused by|Deployment|Detailed log):/;

/**
 * Color a deploy failure as the terminal prints it: the message in red, detail labels dim,
 * commands in blue, and the next step after a blue arrow. The error keeps its plain message,
 * and the log summary that `runDeploy` appends is left as it is.
 */
export function styleDeployFailure(message: string): string {
  const lines = message.split('\n');
  const summaryAt = lines.findIndex((line) =>
    DEPLOY_LOG_SUMMARY_HEADING.test(stripVTControlCharacters(line)),
  );
  const end = summaryAt < 0 ? lines.length : summaryAt;
  const styled = lines.slice(0, end).map((line, index) => {
    const next = /^Next: (.)/.exec(line);
    if (next) {
      return `${pc.blue('→')} ${highlightCommands(next[1].toUpperCase() + line.slice(next[0].length))}`;
    }
    const shown = highlightCommands(line);
    if (index === 0) {
      return pc.red(shown);
    }
    return shown.replace(FAILURE_LABEL, (label) => pc.dim(label));
  });
  return [...styled, ...lines.slice(end)].join('\n');
}

const SERVER_FAILURE_NEXT_STEP =
  'Next: run `void project status` to see what the platform recorded, then `void deploy` to try again.';

/**
 * Format a server-emitted `event: 'error'` payload: the message, the causes the
 * platform sent with it, the deployment, the log and what to do next.
 */
export function formatDeployFailureMessage(
  message: string,
  deploymentId: string | null,
  logPath?: string | null,
  causes?: ReadonlyArray<string>,
): string {
  const lines = [message.trim()];
  for (const cause of causes ?? []) {
    lines.push(`Caused by: ${cause}`);
  }
  return `${appendTrailingLines(lines.join('\n'), deploymentId, logPath)}\n${SERVER_FAILURE_NEXT_STEP}`;
}

/**
 * Format the "stream ended cleanly but no terminal event arrived" case.
 *
 * This is the only call site that should emit the bare "Connection lost during
 * deploy" message — the server closed the NDJSON stream without emitting
 * `done` or `error`, so there is no underlying error to carry.
 */
export function formatConnectionLostMessage(
  deploymentId: string | null,
  logPath?: string | null,
): string {
  return appendTrailingLines('deploy: Connection lost during deploy.', deploymentId, logPath);
}

/**
 * Convert an exception thrown during the deploy NDJSON stream into a
 * user-facing `Error` with a readable message.
 *
 * Four cases:
 *   1. `PlatformApiError` with 409 + a JSON body carrying `{error, deployment}`
 *      — surface the server-supplied error and prefer the body's deployment id.
 *   2. Any other `PlatformApiError` — retain the client's actionable message and
 *      structured error fields; opaque provider failures use a trimmed body snippet.
 *   3. A headers timeout on the last deploy POST attempt — the platform sent
 *      no response in time. Explain that the deploy may still finish and how
 *      to check and retry.
 *   4. Anything else — preserve the original message, plus its root cause when
 *      there is one, under a `Connection lost during deploy: <original>`
 *      prefix so the caller can still tell network, parse, and transport
 *      errors apart.
 */
export function formatStreamDeployError(
  err: unknown,
  deploymentId: string | null,
  logPath?: string | null,
): Error {
  if (err instanceof PlatformApiError) {
    const parsed = parsePlatformErrorBody(err.body);
    const parsedError = platformErrorMessage(parsed) ?? parsed?.error ?? null;
    const parsedDeployment = parsed?.deployment ?? null;
    const effectiveDeploymentId = parsedDeployment ?? deploymentId;

    // cli_outdated: surface the platform's upgrade message verbatim with
    // no "Deploy failed (HTTP 426)" wrapper. The message already includes
    // `npm i -g void@latest`, so adding a status prefix would only obscure
    // the actionable line.
    if (isCliOutdatedError(err) && parsed?.message) {
      err.message = appendTrailingLines(err.message, effectiveDeploymentId, logPath);
      return err;
    }

    if (parsedError || err.status === 401 || err.status === 403 || parsed !== null) {
      err.message = appendTrailingLines(`deploy: ${err.message}`, effectiveDeploymentId, logPath);
      return err;
    }

    const detail = trimSnippet(err.body);
    const base = detail
      ? `deploy: Deploy failed (HTTP ${err.status}): ${detail}`
      : `deploy: Deploy failed (HTTP ${err.status}).`;
    err.message = appendTrailingLines(base, effectiveDeploymentId, logPath);
    return err;
  }

  if (isHeadersTimeoutError(err)) {
    const lines = [
      `deploy: The Void platform did not respond while preparing the deploy. Tried ${DEPLOY_POST_ATTEMPTS} times; the last try waited 5 minutes.`,
      'It may still finish. Check `void project status`, then run `void deploy` again to retry.',
    ];
    if (logPath) {
      lines.push('If this keeps happening, share the detailed log below.');
    }
    return new Error(appendTrailingLines(lines.join('\n'), deploymentId, logPath));
  }

  const original = err instanceof Error ? err.message : String(err);
  const rootCause = err instanceof Error ? describeRootCause(err) : null;
  const detail = rootCause && rootCause !== original ? ` (${rootCause})` : '';
  return new Error(
    appendTrailingLines(
      `deploy: Connection lost during deploy: '${original}'${detail}.`,
      deploymentId,
      logPath,
    ),
  );
}
