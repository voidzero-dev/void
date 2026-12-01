import { spawnSync } from 'node:child_process';
import type { SpawnSyncReturns } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { cloudflareVersionMessageReference } from '@void/deploy-cloudflare';
import type { CloudflareCommandResult, CloudflareOperation } from '@void/deploy-cloudflare';
import { join } from 'pathslash';
import { CF_VERSION_SOURCE_MAX_OUTPUT_BYTES } from './cf-command-values.ts';
import { resolveCloudflareOperationArgv } from './preset.ts';

/** Operations contain public targets only. Secret values travel through stdin. */
export function encodeCloudflareOperation(operation: CloudflareOperation): Array<string> {
  return [JSON.stringify(operation)];
}

type PreparedOperationArgs = { args: Array<string>; dispose?: () => void };

/** Keep recovery records off the command line while leaving stdin available to the operation. */
export function prepareCloudflareOperationArgs(
  operation: CloudflareOperation,
): PreparedOperationArgs {
  if (
    (operation.type === 'versions.upload' ||
      operation.type === 'worker.deploy' ||
      operation.type === 'versions.deploy') &&
    operation.message
  ) {
    const reference = cloudflareVersionMessageReference(operation.message);
    if (reference) {
      if (operation.type === 'versions.deploy') {
        return { args: encodeCloudflareOperation({ ...operation, message: reference }) };
      }
      const directory = mkdtempSync(join(tmpdir(), 'void-cf-operation-'));
      const path = join(directory, 'operation.json');
      const dispose = () => rmSync(directory, { recursive: true, force: true });
      try {
        writeFileSync(path, JSON.stringify(operation), { flag: 'wx', mode: 0o600 });
        return { args: ['--operation-file=' + path], dispose };
      } catch (error) {
        dispose();
        throw error;
      }
    }
  }
  return { args: encodeCloudflareOperation(operation) };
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

export function createCloudflareProcessRunner(options: {
  root: string;
  accountId?: string;
  apiBaseUrl?: string;
  env?: NodeJS.ProcessEnv | (() => NodeJS.ProcessEnv);
  timeoutMs?: number;
}) {
  const [command, ...prefix] = resolveCloudflareOperationArgv();
  return (
    operation: CloudflareOperation,
    run: { capture: boolean; input?: string; cwd?: string },
  ): CloudflareCommandResult => {
    const streaming =
      !run.capture && (operation.type === 'auth.login' || operation.type === 'tail');
    const env = typeof options.env === 'function' ? options.env() : (options.env ?? process.env);
    const prepared = prepareCloudflareOperationArgs(operation);
    let result: SpawnSyncReturns<string>;
    try {
      result = spawnSync(command, [...prefix, ...prepared.args], {
        cwd: run.cwd ?? options.root,
        env: {
          ...env,
          ...(options.accountId ? { CLOUDFLARE_ACCOUNT_ID: options.accountId } : {}),
          ...(options.apiBaseUrl ? { CLOUDFLARE_API_BASE_URL: options.apiBaseUrl } : {}),
        },
        input: run.input,
        encoding: 'utf8',
        shell: false,
        windowsHide: true,
        maxBuffer:
          operation.type === 'versions.view' && operation.includeSource
            ? CF_VERSION_SOURCE_MAX_OUTPUT_BYTES
            : 32 * 1024 * 1024,
        timeout: options.timeoutMs,
        stdio: streaming ? ['inherit', 'inherit', 'inherit'] : ['pipe', 'pipe', 'pipe'],
      });
    } finally {
      prepared.dispose?.();
    }
    const raw = {
      status: result.status ?? 1,
      stdout: result.stdout ?? '',
      stderr: result.stderr ?? '',
      signal: result.signal,
      error: result.error?.message,
    };
    if (streaming) {
      return raw;
    }
    const decoded = decodeCloudflareOperationResult(raw);
    if (!run.capture) {
      writeUncapturedOperationOutput(decoded);
    }
    return decoded;
  };
}
