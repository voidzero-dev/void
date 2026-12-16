import { createHash } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { hasOwnKey } from '../shared/has-own-key.ts';
import {
  aiLoggingChangeLines,
  aiLoggingPreviewLines,
  aiLoggingStatusLine,
  assertAiLoggingPlatform,
} from './operator-ai-logging.ts';
import type { OperatorArgs } from './operator-args.ts';
import {
  exchangeOperatorSession,
  readOperatorApiTokenStdin,
  readOperatorToken,
  removeOperatorToken,
  resolveOperatorOrigin,
  saveOperatorToken,
} from './operator-auth.ts';
import { OperatorClient, OperatorClientError } from './operator-client.ts';
import {
  assertPreviewConfirmsFields,
  requestSupportedPreview,
} from './operator-platform-fields.ts';
import { dim, printSuccess, sanitizeTerminalText } from './output.ts';
import { MINIMAL_RUNTIME_LOGS_NOTE } from './platform-runtime-logs.ts';
import { OPEN_PUBLIC_REQUEST_STATES } from './security-api-types.ts';
import { sanitizeTerminalLogText } from './terminal-log-text.ts';

const MAX_RUNTIME_FOLLOW_ROWS = 10_000;
const BUILD_LOG_DRAIN_TIMEOUT_MS: number = 2 * 60_000;

function printable(value: unknown): string {
  if (value === null || value === undefined) {
    return '—';
  }
  if (typeof value === 'string') {
    // Tenant text must not execute terminal control sequences.
    return sanitizeTerminalText(value);
  }
  if (typeof value === 'object') {
    // JSON escapes C0 controls but leaves C1 controls such as U+009B (CSI) raw.
    return sanitizeTerminalText(JSON.stringify(value));
  }
  return String(value);
}

/**
 * Print build or runtime log text the way `void build logs` and `void logs` do:
 * colors, tabs and newlines are kept and other terminal controls are removed.
 * Other values, such as an object passed to `console.log`, are printed as JSON
 * by `printable`, which strips every control character.
 */
function printableLogText(value: unknown): string {
  if (typeof value === 'string') {
    return sanitizeTerminalLogText(value);
  }
  // A runtime log message is a console call's arguments; join them as `void logs` does.
  // A null argument prints as `null`, not as the missing-field dash.
  if (Array.isArray(value)) {
    return value
      .map((argument) =>
        typeof argument === 'string'
          ? sanitizeTerminalLogText(argument)
          : printable(argument ?? String(argument)),
      )
      .join(' ');
  }
  return printable(value);
}

function table(rows: Array<unknown>, indent: string): Array<string> {
  if (!rows.length) {
    return [`${indent}(none)`];
  }
  if (!rows.every((row) => row && typeof row === 'object' && !Array.isArray(row))) {
    return rows.map((row) => `${indent}${printable(row)}`);
  }
  const records = rows as Array<Record<string, unknown>>;
  const keys = [...new Set(records.flatMap((row) => Object.keys(row)))].filter((key) =>
    records.some((row) => row[key] !== null && typeof row[key] !== 'object'),
  );
  const preferred = [
    'id',
    'name',
    'login',
    'email',
    'slug',
    'status',
    'plan',
    'action',
    'target',
    'created_at',
    'version',
  ];
  const columns = [
    ...preferred.filter((key) => keys.includes(key)),
    ...keys.filter((key) => !preferred.includes(key)),
  ].slice(0, 7);
  if (!columns.length) {
    return records.flatMap((row) => humanLines(row, indent));
  }
  const widths = columns.map((key) =>
    Math.min(64, Math.max(key.length, ...records.map((row) => printable(row[key]).length))),
  );
  const rowText = (values: Array<string>) =>
    indent +
    values
      .map((value, index) => {
        const width = widths[index];
        return (value.length > width ? `${value.slice(0, width - 1)}…` : value).padEnd(width);
      })
      .join('  ')
      .trimEnd();
  return [
    rowText(columns.map((key) => key.toUpperCase())),
    ...records.map((row) => rowText(columns.map((key) => printable(row[key])))),
  ];
}

/**
 * One audit log entry as a table row: who acted, in what role, and the CI
 * token they acted through. The raw entry nests the secret's name and the
 * token in `details`, which the generic table can't show; `--json` keeps it.
 */
function projectAuditRow(entry: unknown) {
  const event = entry as Record<string, unknown>;
  const details = (event.details ?? {}) as Record<string, unknown>;
  const credential = details.credential as Record<string, unknown> | undefined;
  return {
    created_at: event.created_at,
    action: event.action,
    subject: details.secret ?? event.subject_user_id,
    actor: event.actor_kind === 'system' ? 'Void' : event.actor_user_id,
    role: event.actor_kind === 'installation_admin' ? 'platform admin' : event.actor_role,
    via: credential ? `token ${String(credential.name)} (${String(credential.id)})` : null,
  };
}

function eventLines(events: Array<unknown>, indent: string): Array<string> {
  if (!events.length) {
    return [`${indent}(none)`];
  }
  return events.flatMap((event, index) => [
    `${indent}${index + 1}.`,
    ...humanLines(event, `${indent}  `),
  ]);
}

const LABEL_WORDS = {
  api: 'API',
  dns: 'DNS',
  github: 'GitHub',
  http: 'HTTP',
  id: 'ID',
  ids: 'IDs',
  oauth: 'OAuth',
  oidc: 'OIDC',
  url: 'URL',
  urls: 'URLs',
} satisfies Record<string, string>;

// API field names are camelCase or snake_case. Any other key is data, such as
// a worker name ('email-gateway') or a model ID ('@cf/zai-org/glm-5.3'), and
// prints as it is.
function isFieldName(key: string): boolean {
  for (const char of key) {
    const letterOrDigit =
      (char >= 'a' && char <= 'z') || (char >= 'A' && char <= 'Z') || (char >= '0' && char <= '9');
    if (!letterOrDigit && char !== '_') {
      return false;
    }
  }
  return true;
}

function fieldLabel(key: string): string {
  if (!isFieldName(key)) {
    return key;
  }
  const words = key
    .replaceAll(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[\s_-]+/)
    .filter(Boolean)
    .map((word) => word.toLowerCase())
    .map((word) => (hasOwnKey(LABEL_WORDS, word) ? LABEL_WORDS[word] : word));
  if (words[0]) {
    words[0] = words[0][0].toUpperCase() + words[0].slice(1);
  }
  return words.join(' ');
}

export function humanLines(value: unknown, indent = ''): Array<string> {
  if (Array.isArray(value)) {
    return table(value, indent);
  }
  if (!value || typeof value !== 'object') {
    return [`${indent}${printable(value)}`];
  }
  return Object.entries(value).flatMap(([key, item]) => {
    const label = fieldLabel(key);
    if (Array.isArray(item)) {
      return [
        `${indent}${label}:`,
        ...(key === 'events' ? eventLines(item, `${indent}  `) : table(item, `${indent}  `)),
      ];
    }
    if (item && typeof item === 'object') {
      return [`${indent}${label}:`, ...humanLines(item, `${indent}  `)];
    }
    return [`${indent}${label}: ${printable(item)}`];
  });
}

function output(value: unknown, json: boolean): void {
  console.log(json ? JSON.stringify(value) : humanLines(value).join('\n'));
}

const ZERO_TRUST_STATUS_COMMAND = '`void platform zero-trust status`';

function outputMutation(result: Record<string, unknown>, args: OperatorArgs): void {
  output(result, args.json);
  // Some successful HTTP responses checkpoint work rather than complete it.
  const configuration = result.configuration as { status?: string } | undefined;
  if (
    !args.json &&
    args.group === 'zero-trust' &&
    (configuration?.status === 'configuring' || configuration?.status === 'disabling')
  ) {
    // Each request applies one step and releases the saved operation to scheduled maintenance.
    console.log(
      `Zero Trust is still applying this change. Void continues it within a few minutes; follow it with ${ZERO_TRUST_STATUS_COMMAND}.`,
    );
  }
  const project = result.project as { state?: string; last_error?: string | null } | undefined;
  // A public request that is still open has not made the project public.
  const publicRequest = result.publicRequest as { state?: string } | null | undefined;
  if (
    args.json ||
    (publicRequest?.state !== undefined && OPEN_PUBLIC_REQUEST_STATES.has(publicRequest.state)) ||
    result.ok === false ||
    result.partial === true ||
    result.complete === false ||
    result.error ||
    (result.operationStatus && result.operationStatus !== 'completed') ||
    (configuration?.status &&
      configuration.status !== 'ready' &&
      configuration.status !== 'disabled') ||
    project?.state === 'reconciling' ||
    project?.state === 'error' ||
    project?.last_error
  ) {
    return;
  }
  printSuccess(`Platform ${args.group} ${args.action} completed.`);
}

function outputLogs(
  result: Record<string, unknown>,
  json: boolean,
  state: { runtimeLogsNoted?: boolean } = {},
): void {
  if (json) {
    output(result, true);
    return;
  }
  const minimal = result.runtimeLogs === 'minimal';
  if (minimal && !state.runtimeLogsNoted) {
    // Follow polls print it once.
    state.runtimeLogsNoted = true;
    console.log(dim(MINIMAL_RUNTIME_LOGS_NOTE));
  }
  if (Array.isArray(result.lines)) {
    for (const entry of result.lines) {
      if (entry && typeof entry === 'object') {
        const line = entry as Record<string, unknown>;
        console.log(
          `${line.ts ? `[${printable(line.ts)}] ` : ''}${printableLogText(line.line ?? line.text ?? entry)}`,
        );
      } else {
        console.log(printable(entry));
      }
    }
    if (result.external) {
      console.log(`External build logs: ${printable(result.external)}`);
    }
    if (result.terminal) {
      console.log(`Build ${printable(result.status ?? 'finished')}.`);
    }
  } else if (Array.isArray(result.data)) {
    for (const entry of result.data) {
      if (!entry || typeof entry !== 'object') {
        console.log(printable(entry));
        continue;
      }
      const row = entry as Record<string, unknown>;
      const parts = [
        printable(row.timestamp ?? row.ts),
        printable(row.method),
        printable(row.url),
        printable(row.status ?? row.statusCode ?? row.outcome),
      ];
      // Minimal runtime logs record no URL or messages; their lines skip them.
      console.log((minimal ? parts.filter((part) => part !== '') : parts).join(' '));
      if (Array.isArray(row.logs)) {
        for (const log of row.logs) {
          if (log && typeof log === 'object') {
            const record = log as Record<string, unknown>;
            const level = record.level ? `[${printable(record.level)}] ` : '';
            if (minimal && Array.isArray(record.message) && record.message.length === 0) {
              console.log(`  ${level.trimEnd()}`);
            } else {
              console.log(`  ${level}${printableLogText(record.message ?? log)}`);
            }
          } else {
            console.log(`  ${printable(log)}`);
          }
        }
      }
      if (Array.isArray(row.exceptions)) {
        for (const exception of row.exceptions) {
          if (exception && typeof exception === 'object') {
            const record = exception as Record<string, unknown>;
            if (minimal && record.message === '' && record.name) {
              console.log(`  ${printable(record.name)}`);
            } else {
              const name = record.name ? `${printable(record.name)}: ` : '';
              console.log(`  ${name}${printableLogText(record.message ?? exception)}`);
            }
          } else {
            console.log(`  ${printable(exception)}`);
          }
        }
      }
    }
    if (result.nextCursor) {
      console.log(`Next cursor: ${printable(result.nextCursor)}`);
    }
  } else {
    output(result, false);
  }
}

function operationRecoveryFence(value: unknown) {
  const target =
    value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  if (
    !target ||
    typeof target.stepId !== 'string' ||
    typeof target.attempt !== 'number' ||
    !Number.isSafeInteger(target.attempt) ||
    typeof target.requestDigest !== 'string' ||
    typeof target.resourceIdentity !== 'string' ||
    typeof target.connectionId !== 'string' ||
    typeof target.desiredGeneration !== 'number' ||
    !Number.isSafeInteger(target.desiredGeneration) ||
    (target.routeId !== null && typeof target.routeId !== 'string') ||
    (target.routeDesiredGeneration !== null &&
      (typeof target.routeDesiredGeneration !== 'number' ||
        !Number.isSafeInteger(target.routeDesiredGeneration)))
  ) {
    throw new OperatorClientError(
      'The server did not return a valid email operation recovery fence. No change was requested.',
      'invalid_preview',
    );
  }
  return {
    stepId: target.stepId,
    attempt: target.attempt,
    requestDigest: target.requestDigest,
    resourceIdentity: target.resourceIdentity,
    connectionId: target.connectionId,
    desiredGeneration: target.desiredGeneration,
    routeId: target.routeId,
    routeDesiredGeneration: target.routeDesiredGeneration,
  };
}

function runtimeLogFingerprint(row: unknown): string {
  const ingestedAt =
    row && typeof row === 'object' && !Array.isArray(row)
      ? (row as Record<string, unknown>).ingestedAt
      : undefined;
  if (
    !row ||
    typeof row !== 'object' ||
    Array.isArray(row) ||
    typeof ingestedAt !== 'number' ||
    !Number.isSafeInteger(ingestedAt)
  ) {
    throw new OperatorClientError(
      'Runtime log response has an invalid ingestion cursor.',
      'invalid_response',
    );
  }
  return createHash('sha256').update(JSON.stringify(row)).digest('base64url');
}

async function confirmOperatorMutation(
  origin: string,
  preview: Record<string, unknown>,
  args: Pick<OperatorArgs, 'yes' | 'plan' | 'json'>,
): Promise<boolean> {
  if (args.plan) {
    output({ origin, ...preview }, args.json);
    return false;
  }
  // Unattended JSON mode reserves stderr for a single structured failure.
  // The server preview still runs and is validated before every mutation.
  if (!args.json || !args.yes) {
    process.stderr.write(`${JSON.stringify({ origin, ...preview }, null, 2)}\n`);
  }
  if (args.yes) {
    return true;
  }
  if (!process.stdin.isTTY || !process.stderr.isTTY) {
    throw new OperatorClientError(
      'Mutations in non-interactive mode require --yes or --plan.',
      'confirmation_required',
    );
  }
  const prompt = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = await prompt.question(`Apply this change to ${origin}? [y/N] `);
    if (!/^y(es)?$/i.test(answer.trim())) {
      throw new OperatorClientError('Cancelled.', 'cancelled');
    }
    return true;
  } finally {
    prompt.close();
  }
}

async function runAuth(origin: string, args: OperatorArgs): Promise<void> {
  if (args.action === 'login' || (args.action === 'token' && args.tokenStdin)) {
    if (!args.tokenStdin && !process.stdin.isTTY) {
      throw new OperatorClientError(
        'Browser login requires an interactive terminal. Use --token-stdin to exchange an API session.',
        'interactive_login_required',
      );
    }
    const apiToken = args.tokenStdin
      ? await readOperatorApiTokenStdin()
      : await (async () => {
          const { discoverPlatform } = await import('./platform-cmd.ts');
          const { selectPlatformLoginMethod } = await import('./login.ts');
          const { runPlatformLogin } = await import('./auth.ts');
          const method = await selectPlatformLoginMethod(
            await discoverPlatform(origin),
            args.provider,
          );
          return runPlatformLogin(origin, method.id, (url) =>
            process.stderr.write(`Sign in at ${url}\n`),
          );
        })();
    const session = await exchangeOperatorSession(origin, apiToken);
    const { token, ...identity } = session;
    if (args.action === 'token') {
      if (args.json) {
        output({ origin, ...session }, true);
      } else {
        console.log(token);
      }
    } else {
      saveOperatorToken(origin, token);
      output({ origin, ...identity }, args.json);
      if (!args.json) {
        printSuccess('Signed in to platform administration.');
      }
    }
    return;
  }
  const token = readOperatorToken(origin);
  const client = new OperatorClient(origin, token);
  if (args.action === 'logout') {
    try {
      await client.request('/session/logout', { method: 'POST', body: {} });
    } catch (error) {
      // An already expired/revoked session may still be removed locally.
      if (!(error instanceof OperatorClientError) || error.status !== 401) {
        throw error;
      }
    }
    removeOperatorToken(origin);
    output(
      {
        origin,
        ok: true,
        ...(process.env.VOID_OPERATOR_TOKEN
          ? { message: 'Operator session revoked. Unset VOID_OPERATOR_TOKEN in your shell.' }
          : {}),
      },
      args.json,
    );
    if (!args.json) {
      printSuccess('Signed out of platform administration.');
    }
  } else {
    const session = await client.request('/session');
    if (args.action === 'token') {
      if (args.json) {
        output({ origin, token, ...session }, true);
      } else {
        console.log(token);
      }
    } else {
      output({ origin, ...session }, args.json);
    }
  }
}

/**
 * Seconds a `503 platform busy` refusal asks the follow loop to wait, or null for any other error.
 * The operator API puts `retryAfterSeconds` in `details`; a missing or odd value waits a minute.
 */
function platformBusyWait(error: unknown): number | null {
  if (
    !(error instanceof OperatorClientError) ||
    error.status !== 503 ||
    error.code !== 'platform busy'
  ) {
    return null;
  }
  const seconds =
    error.details && typeof error.details === 'object'
      ? (error.details as { retryAfterSeconds?: unknown }).retryAfterSeconds
      : undefined;
  return typeof seconds === 'number' && Number.isFinite(seconds)
    ? Math.min(Math.max(Math.ceil(seconds), 1), 600)
    : 60;
}

/** Poll cursors until interrupted (runtime) or terminal (build), without mutation retries. */
export async function followOperatorLogs(
  client: OperatorClient,
  args: OperatorArgs,
  signal?: AbortSignal,
  pollIntervalMs = 2000,
  wait: (ms: number, signal: AbortSignal) => Promise<void> = (ms, signal) =>
    delay(ms, undefined, { signal }),
): Promise<void> {
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGINT', stop);
  const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  const query = { ...args.query };
  let terminalBuildSince: number | null = null;
  let previousRuntimeRows = new Map<string, number>();
  let currentRuntimeRows = new Map<string, number>();
  let currentRuntimeRowCount = 0;
  const outputState = {};
  try {
    while (!combined.aborted) {
      let result: Record<string, unknown>;
      try {
        result = await client.request(args.path, { query, signal: combined });
      } catch (error) {
        // The platform's shared Cloudflare read budget is spent: wait as asked, then poll again.
        const seconds = platformBusyWait(error);
        if (seconds === null || combined.aborted) {
          throw error;
        }
        const line = dim(`Platform busy; waiting ${seconds}s before the next poll.`);
        // Keep stdout to JSON rows under --json.
        if (args.json) {
          console.error(line);
        } else {
          console.log(line);
        }
        await wait(seconds * 1000, combined);
        continue;
      }
      let visibleResult = result;
      if (args.group === 'deployment') {
        if (!Array.isArray(result.data)) {
          throw new OperatorClientError(
            'Runtime log response is missing its data rows.',
            'invalid_response',
          );
        }
        const data = result.data.filter((row) => {
          currentRuntimeRowCount++;
          if (currentRuntimeRowCount > MAX_RUNTIME_FOLLOW_ROWS) {
            throw new OperatorClientError(
              `Runtime log follow window exceeded ${MAX_RUNTIME_FOLLOW_ROWS} rows. Retry without --follow and query a narrower history.`,
              'invalid_response',
            );
          }
          const fingerprint = runtimeLogFingerprint(row);
          const occurrence = (currentRuntimeRows.get(fingerprint) ?? 0) + 1;
          currentRuntimeRows.set(fingerprint, occurrence);
          return occurrence > (previousRuntimeRows.get(fingerprint) ?? 0);
        });
        visibleResult = { ...result, data };
      }
      outputLogs(visibleResult, args.json, outputState);
      if (args.group === 'build') {
        if (
          typeof result.lastSeq !== 'number' ||
          !Number.isSafeInteger(result.lastSeq) ||
          result.lastSeq < Number(query.since ?? 0)
        ) {
          throw new OperatorClientError(
            'Build log response has an invalid cursor.',
            'invalid_response',
          );
        }
        const previousSeq = Number(query.since ?? 0);
        query.since = String(result.lastSeq);
        if (result.hasMore === true) {
          if (result.lastSeq === previousSeq) {
            throw new OperatorClientError(
              'Build log pagination did not advance.',
              'invalid_response',
            );
          }
          continue;
        }
        if (
          result.logsComplete !== undefined &&
          result.logsComplete !== null &&
          typeof result.logsComplete !== 'boolean'
        ) {
          throw new OperatorClientError(
            'Build log response has an invalid completion state.',
            'invalid_response',
          );
        }
        if (result.terminal === true) {
          if (result.logsComplete === true) {
            return;
          }
          // `null` means the current server cannot prove completion. `undefined`
          // comes from platforms before 0.20.0. Operator commands do not run the
          // minimum platform version check, so keep it.
          if (result.logsComplete === null || result.logsComplete === undefined) {
            throw new OperatorClientError(
              'This platform cannot confirm that the final build logs were captured. Upgrade the platform runtime, or read the retained logs without --follow.',
              'log_completion_unavailable',
            );
          }
          const now = Date.now();
          terminalBuildSince ??= now;
          if (now - terminalBuildSince >= BUILD_LOG_DRAIN_TIMEOUT_MS) {
            throw new OperatorClientError(
              'Build finished, but its log producer did not confirm completion. Retry the command to recover the final log tail.',
              'invalid_response',
            );
          }
        } else {
          terminalBuildSince = null;
        }
      } else {
        if (typeof result.nextCursor === 'string' && result.nextCursor) {
          if (result.nextCursor === query.cursor) {
            throw new OperatorClientError(
              'Runtime log pagination did not advance.',
              'invalid_response',
            );
          }
          query.cursor = result.nextCursor;
          continue;
        }
        delete query.cursor;
        if (typeof result.watermark !== 'string' && typeof result.watermark !== 'number') {
          throw new OperatorClientError(
            'Runtime log response is missing its follow watermark.',
            'invalid_response',
          );
        }
        previousRuntimeRows = currentRuntimeRows;
        currentRuntimeRows = new Map();
        currentRuntimeRowCount = 0;
        query.after = String(result.watermark);
        delete query.since;
      }
      await wait(pollIntervalMs, combined);
    }
  } catch (error) {
    if (!combined.aborted) {
      throw error;
    }
  } finally {
    process.removeListener('SIGINT', stop);
  }
}

async function migrateDeploymentAssets(
  client: OperatorClient,
  origin: string,
  args: OperatorArgs,
): Promise<void> {
  const target = decodeURIComponent(
    args.path.slice('/deployments/'.length, -'/migrate-assets'.length),
  );
  const seenCursors = new Set<string>();
  let body = { ...args.body };
  if (typeof body.cursor === 'string') {
    seenCursors.add(body.cursor);
  }
  let authorized = false;
  while (true) {
    const preview = await client.request(args.path, {
      method: 'POST',
      body: { ...body, dryRun: true },
      timeoutMs: args.timeoutMs,
    });
    if (
      preview.dryRun !== true ||
      preview.action !== 'deployment.migrate-assets' ||
      preview.target !== target ||
      typeof preview.expected !== 'string' ||
      !preview.expected.trim()
    ) {
      throw new OperatorClientError(
        'The server did not return a valid asset migration preview. No asset batch was requested.',
        'invalid_preview',
      );
    }
    if (
      !(await confirmOperatorMutation(
        origin,
        {
          ...preview,
          scope:
            'Copy and verify all remaining asset batches for this deployment; keep original assets.',
        },
        authorized ? { ...args, yes: true } : args,
      ))
    ) {
      return;
    }
    authorized = true;
    // Each batch is pinned to its own preview. Failed or ambiguous writes are never retried.
    const result = await client.request(args.path, {
      method: 'POST',
      body: { ...body, expected: preview.expected },
      timeoutMs: args.timeoutMs,
    });
    const nextCursor = result.nextCursor;
    if (
      result.dryRun !== false ||
      result.action !== 'deployment.migrate-assets' ||
      result.target !== target ||
      typeof result.complete !== 'boolean' ||
      (result.complete
        ? nextCursor !== null
        : typeof nextCursor !== 'string' || !nextCursor.trim() || seenCursors.has(nextCursor))
    ) {
      throw new OperatorClientError(
        'The server returned an invalid asset migration continuation. Inspect the deployment before resuming; no batch was retried.',
        'invalid_response',
        undefined,
        { target, lastSuccessfulCursor: body.cursor ?? null, result },
      );
    }
    // Preserve each successful continuation in stdout if a later batch fails or is interrupted.
    output(result, args.json);
    if (result.complete) {
      if (!args.json) {
        printSuccess('Deployment assets migrated.');
      }
      return;
    }
    const cursor = nextCursor as string;
    seenCursors.add(cursor);
    body = { ...args.body, cursor };
  }
}

/** The project ID from the request path `/projects/:id/ai-logging`. */
function aiLoggingProjectId(args: OperatorArgs): string {
  return decodeURIComponent(args.path.slice('/projects/'.length, -'/ai-logging'.length));
}

export async function runOperatorCommand(args: OperatorArgs): Promise<void> {
  if (!args.action) {
    const { printHelpPage } = await import('./help.ts');
    printHelpPage(['platform', args.group]);
    return;
  }
  const origin = resolveOperatorOrigin(args.connection);
  if (args.group === 'auth') {
    return runAuth(origin, args);
  }
  const client = new OperatorClient(origin, readOperatorToken(origin));
  // Fail before contacting the server when unattended mutation authorization is missing.
  // The security probe is a check, not a change, so it needs no confirmation.
  if (
    args.method === 'POST' &&
    !(args.group === 'security' && args.action === 'probe') &&
    !args.plan &&
    !args.yes &&
    (!process.stdin.isTTY || !process.stderr.isTTY)
  ) {
    throw new OperatorClientError(
      'Mutations in non-interactive mode require --yes or --plan.',
      'confirmation_required',
    );
  }
  if (args.group === 'security') {
    const { runSecurityOperatorCommand } = await import('./operator-security.ts');
    return runSecurityOperatorCommand(client, origin, args, {
      output,
      outputMutation,
      confirm: confirmOperatorMutation,
    });
  }
  if (args.method === 'POST') {
    if (args.group === 'deployment' && args.action === 'migrate-assets') {
      return migrateDeploymentAssets(client, origin, args);
    }
    const aiLogging = args.group === 'project' && args.action === 'ai-logging';
    if (aiLogging) {
      await assertAiLoggingPlatform(origin);
    }
    // Read once for preview and apply; the server excludes the token from audit output.
    if (
      args.tokenStdin &&
      ((args.group === 'email' &&
        (args.action === 'domain-add' || args.action === 'domain-remove')) ||
        (args.group === 'zero-trust' && args.action === 'configure'))
    ) {
      args = { ...args, body: { ...args.body, apiToken: await readOperatorApiTokenStdin() } };
    }
    const preview = await requestSupportedPreview(args, () =>
      client.request(args.path, {
        method: 'POST',
        body: { ...args.body, dryRun: true },
        timeoutMs: args.timeoutMs,
      }),
    );
    if (
      preview.dryRun !== true ||
      typeof preview.action !== 'string' ||
      !Object.hasOwn(preview, 'target')
    ) {
      throw new OperatorClientError(
        'The server did not return a valid mutation preview. No change was requested.',
        'invalid_preview',
      );
    }
    let recoveryFence: Partial<ReturnType<typeof operationRecoveryFence>> & {
      recoveryFence?: string;
    } =
      args.group === 'email' && args.action === 'operation-resolve'
        ? operationRecoveryFence(preview.target)
        : {};
    if (args.group === 'email' && args.action === 'shared-recipient-resolve') {
      const target = preview.target as Record<string, unknown> | null;
      if (
        !target ||
        typeof target.recoveryFence !== 'string' ||
        !/^[a-f0-9]{64}$/.test(target.recoveryFence)
      ) {
        throw new OperatorClientError(
          'The server did not return a valid shared recipient recovery fence. No change was requested.',
          'invalid_preview',
        );
      }
      recoveryFence = { recoveryFence: target.recoveryFence };
    }
    assertPreviewConfirmsFields(args, preview);
    if (aiLogging && args.plan && !args.json) {
      console.log(aiLoggingPreviewLines(aiLoggingProjectId(args), preview).join('\n'));
      return;
    }
    if (!(await confirmOperatorMutation(origin, preview, args))) {
      return;
    }
    const body = {
      ...args.body,
      ...(args.group === 'worker' && args.action === 'rollback-all'
        ? { versions: preview.versions }
        : {}),
      ...(args.group === 'project' && args.action === 'normalize'
        ? { expected: preview.changes }
        : {}),
      ...recoveryFence,
    };
    const zeroTrustOperation =
      args.group === 'zero-trust' &&
      (args.action === 'configure' || args.action === 'reconcile' || args.action === 'disable');
    const result = await client.request(args.path, {
      method: 'POST',
      body,
      timeoutMs: args.timeoutMs,
      ...(zeroTrustOperation
        ? {
            unknownOutcome: `Void continues a started Zero Trust change within a few minutes; follow it with ${ZERO_TRUST_STATUS_COMMAND} before retrying.`,
          }
        : {}),
    });
    if (aiLogging && !args.json) {
      console.log(aiLoggingChangeLines(aiLoggingProjectId(args), result).join('\n'));
      return;
    }
    outputMutation(result, args);
  } else if (args.follow) {
    await followOperatorLogs(client, args);
  } else {
    const result = await client.request(args.path, { query: args.query });
    if (args.action === 'logs' && args.group !== 'email') {
      outputLogs(result, args.json);
    } else if (
      args.group === 'system' &&
      args.action === 'asset-migrations' &&
      !args.json &&
      Array.isArray(result.deployments)
    ) {
      // Keep every migration count and protection flag visible without table truncation.
      console.log(
        [
          ...humanLines({ pagination: result.pagination }),
          'Deployments:',
          ...eventLines(result.deployments, '  '),
        ].join('\n'),
      );
    } else if (
      args.group === 'project' &&
      args.action === 'audit-log' &&
      !args.json &&
      Array.isArray(result.entries)
    ) {
      output({ ...result, entries: result.entries.map(projectAuditRow) }, false);
    } else if (args.group === 'project' && args.action === 'show' && !args.json) {
      // One readable line instead of the raw AI logging fields; --json keeps them all.
      const { aiLogging, ...project } = result;
      const line = aiLoggingStatusLine(aiLogging);
      console.log((line ? [...humanLines(project), line] : humanLines(result)).join('\n'));
    } else {
      output(result, args.json);
    }
    if (result.allOk === false) {
      process.exitCode = 1;
    }
  }
}
