import { spawn, spawnSync } from 'node:child_process';
import { mkdtempDisposableSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import type { CloudflareCommandResult, CloudflareOperation } from '@void/deploy-cloudflare';
import { join } from 'pathslash';
import { CF_VERSION_SOURCE_MAX_OUTPUT_BYTES } from './cf-command-values.ts';
import { Buffer } from './node-buffer.ts';
import { resolveCloudflareOperationArgv } from './preset.ts';
import { stopCommand, stopWithCli } from './subprocess.ts';

/** Operations contain public targets only. Secret values travel through stdin. */
export function encodeCloudflareOperation(
  operation: CloudflareOperation,
  files?: DisposableStack,
): Array<string> {
  const json = JSON.stringify(operation);
  // Leave room for cf's executable and the remaining argv on Windows. Stdin belongs to the operation.
  if (!files || json.length < 8 * 1024) {
    return [json];
  }
  const directory = files.use(mkdtempDisposableSync(join(tmpdir(), 'void-cf-operation-')));
  const path = join(directory.path, 'operation.json');
  writeFileSync(path, json, { mode: 0o600 });
  return ['--operation-file=' + path];
}

type ProcessResult = {
  status: number | null;
  stdout: string;
  stderr: string;
  signal?: NodeJS.Signals | null;
  error?: string | null;
};

type OperationEnvelopeFields = {
  data?: unknown;
  errorCode?: number;
  errors?: Array<{ code?: number; message: string }>;
  failure?: CloudflareCommandResult['failure'];
  signal?: NodeJS.Signals | null;
  error?: string | null;
};

/** Keyed by the runner's failure union, so a new failure cannot be left off the whitelist. */
const CLOUDFLARE_COMMAND_FAILURES: Record<NonNullable<CloudflareCommandResult['failure']>, true> = {
  'not-found': true,
  'durable-migration': true,
  'containers-unavailable': true,
  'version-history-changed': true,
};

/** True only for a child that ran to completion with a clean exit 0. */
export function isCleanCloudflareExit(
  result: Pick<ProcessResult, 'status' | 'signal' | 'error'>,
): boolean {
  return (
    result.status === 0 &&
    (result.signal === null || result.signal === undefined) &&
    (result.error === null || result.error === undefined || result.error === '')
  );
}

/** Decode the private process envelope once, retaining cancellation provenance. */
export function decodeCloudflareOperationResult<T extends ProcessResult>(
  result: T,
): T & OperationEnvelopeFields {
  if (result.signal || result.error || result.status === null) {
    return result;
  }
  if (!result.stdout.trim() && result.status !== 0) {
    return result;
  }
  try {
    const value: unknown = JSON.parse(result.stdout);
    if (
      !value ||
      typeof value !== 'object' ||
      Array.isArray(value) ||
      !('operationResult' in value) ||
      value.operationResult !== 1
    ) {
      throw new Error('Invalid operation envelope.');
    }
    const envelope = value as OperationEnvelopeFields & { output?: string };
    if (
      (envelope.output !== undefined && typeof envelope.output !== 'string') ||
      (envelope.signal !== null &&
        envelope.signal !== undefined &&
        typeof envelope.signal !== 'string') ||
      (envelope.error !== null &&
        envelope.error !== undefined &&
        typeof envelope.error !== 'string') ||
      (envelope.errorCode !== undefined && !Number.isSafeInteger(envelope.errorCode)) ||
      (envelope.failure !== undefined &&
        (typeof envelope.failure !== 'string' ||
          !Object.hasOwn(CLOUDFLARE_COMMAND_FAILURES, envelope.failure))) ||
      (envelope.errors !== undefined &&
        (!Array.isArray(envelope.errors) ||
          envelope.errors.some(
            (error) =>
              !error ||
              typeof error !== 'object' ||
              typeof error.message !== 'string' ||
              (error.code !== undefined && !Number.isSafeInteger(error.code)),
          )))
    ) {
      throw new Error('Invalid operation envelope fields.');
    }
    if (envelope.signal || envelope.error) {
      return { ...result, status: 1, stdout: '', signal: envelope.signal, error: envelope.error };
    }
    return {
      ...result,
      stdout: envelope.output ?? '',
      data: envelope.data,
      errorCode: envelope.errorCode,
      errors: envelope.errors,
      failure: envelope.failure,
    };
  } catch {
    return {
      ...result,
      status: 1,
      stdout: '',
      stderr: [result.stderr, 'Cloudflare tooling returned an invalid operation response.']
        .filter(Boolean)
        .join('\n'),
    };
  }
}

/** Echo a decoded result to the terminal when the caller did not capture it. */
function writeUncapturedOperationOutput(result: { stdout: string; stderr: string }): void {
  if (result.stdout) {
    process.stdout.write(result.stdout);
  }
  if (result.stderr) {
    process.stderr.write(result.stderr);
  }
}

/**
 * cf limits each API request to 60 seconds, but not an upload's body or an
 * operation's sequence of requests. These bound a whole operation instead.
 */
const OPERATION_TIMEOUT_MS = 10 * 60 * 1000;
const LONG_OPERATION_TIMEOUT_MS = 30 * 60 * 1000;
/** Operations that upload a Worker, assets or SQL, or apply them to a database. */
const LONG_OPERATIONS: ReadonlySet<CloudflareOperation['type']> = new Set([
  'versions.upload',
  'worker.deploy',
  'previews.deploy',
  'd1.execute',
  'd1.import',
  'd1.migrations.apply',
  'd1.time-travel.restore',
]);

/** How long an operation may run before Void stops it. */
export function cloudflareOperationTimeoutMs(type: CloudflareOperation['type']): number {
  return LONG_OPERATIONS.has(type) ? LONG_OPERATION_TIMEOUT_MS : OPERATION_TIMEOUT_MS;
}

function formatDuration(ms: number): string {
  const minutes = ms / 60_000;
  if (Number.isInteger(minutes)) {
    return minutes === 1 ? '1 minute' : `${minutes} minutes`;
  }
  const seconds = Math.ceil(ms / 1000);
  return seconds === 1 ? '1 second' : `${seconds} seconds`;
}

/**
 * Run an operation child without blocking the event loop, so spinners keep
 * animating. The child leads its own process group, so stopping it also stops
 * the cf processes it started.
 */
function runOperationChild(
  command: string,
  args: Array<string>,
  options: {
    type: CloudflareOperation['type'];
    cwd: string;
    env: NodeJS.ProcessEnv;
    input?: string;
    maxBuffer: number;
    timeoutMs: number;
  },
): Promise<ProcessResult> {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });
    const release = stopWithCli(child);
    const stdout: Array<Buffer> = [];
    const stderr: Array<Buffer> = [];
    let bytes = 0;
    let error: string | undefined;
    const stop = (reason: string): void => {
      if (error === undefined) {
        error = reason;
        stopCommand(child);
      }
    };
    const timer = setTimeout(
      () =>
        stop(
          `Cloudflare operation ${options.type} did not finish within ${formatDuration(options.timeoutMs)}, so Void stopped it. Check your network connection and https://www.cloudflarestatus.com, then retry.`,
        ),
      options.timeoutMs,
    );
    const collect = (chunks: Array<Buffer>) => (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > options.maxBuffer) {
        stop(`Cloudflare operation ${options.type} returned more output than Void accepts.`);
      } else {
        chunks.push(chunk);
      }
    };
    child.stdout.on('data', collect(stdout));
    child.stderr.on('data', collect(stderr));
    // The child can exit before it reads its input.
    child.stdin.on('error', () => {});
    child.stdin.end(options.input);
    child.once('error', (cause) => {
      error ??= cause.message;
    });
    child.once('close', (status, signal) => {
      clearTimeout(timer);
      release();
      const output = Buffer.concat(stderr).toString('utf8');
      resolve({
        status: error === undefined ? status : null,
        stdout: Buffer.concat(stdout).toString('utf8'),
        // Callers that print stderr first still say why Void stopped the operation.
        stderr: error === undefined ? output : [output.trimEnd(), error].filter(Boolean).join('\n'),
        signal: error === undefined ? signal : null,
        error,
      });
    });
  });
}

export function createCloudflareProcessRunner(options: {
  root: string;
  accountId?: string;
  apiBaseUrl?: string;
  env?: NodeJS.ProcessEnv | (() => NodeJS.ProcessEnv);
  /** Replaces each operation's own limit. */
  timeoutMs?: number;
}) {
  const [command, ...prefix] = resolveCloudflareOperationArgv();
  return async (
    operation: CloudflareOperation,
    run: { capture: boolean; input?: string; cwd?: string },
  ): Promise<CloudflareCommandResult> => {
    const streaming =
      !run.capture && (operation.type === 'auth.login' || operation.type === 'tail');
    const baseEnv =
      typeof options.env === 'function' ? options.env() : (options.env ?? process.env);
    const env = {
      ...baseEnv,
      ...(options.accountId ? { CLOUDFLARE_ACCOUNT_ID: options.accountId } : {}),
      ...(options.apiBaseUrl ? { CLOUDFLARE_API_BASE_URL: options.apiBaseUrl } : {}),
    };
    const cwd = run.cwd ?? options.root;
    // Disposed once the child has exited, after it has read the operation file.
    using files = new DisposableStack();
    const args = [...prefix, ...encodeCloudflareOperation(operation, files)];
    if (streaming) {
      // Login and tail own the terminal until they end, as an interactive command does.
      const result = spawnSync(command, args, {
        cwd,
        env,
        shell: false,
        windowsHide: true,
        timeout: options.timeoutMs,
        stdio: ['inherit', 'inherit', 'inherit'],
      });
      return {
        status: result.status ?? 1,
        stdout: '',
        stderr: '',
        signal: result.signal,
        error: result.error?.message,
      };
    }
    const result = await runOperationChild(command, args, {
      type: operation.type,
      cwd,
      env,
      input: run.input,
      maxBuffer:
        operation.type === 'versions.view' && operation.includeSource
          ? CF_VERSION_SOURCE_MAX_OUTPUT_BYTES
          : 32 * 1024 * 1024,
      timeoutMs: options.timeoutMs ?? cloudflareOperationTimeoutMs(operation.type),
    });
    const decoded = decodeCloudflareOperationResult({ ...result, status: result.status ?? 1 });
    if (!run.capture) {
      writeUncapturedOperationOutput(decoded);
    }
    return decoded;
  };
}
