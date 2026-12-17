/**
 * Async forms of `spawnSync`, `execFileSync` and `execSync` for tests. A synchronous child
 * process blocks the Vitest worker, and every other test in it, until the child exits.
 *
 * Each function resolves to what its synchronous counterpart returns, and rejects where it
 * throws, so a test asserts on the same `status`, `stdout` and `stderr`. Node's promisified
 * `execFile` differs: it resolves to `{ stdout, stderr }`, reports the exit code as `code`
 * instead of `status`, and has no `input` option.
 */
import { spawn } from 'node:child_process';
import type {
  ExecFileSyncOptions,
  ExecFileSyncOptionsWithBufferEncoding,
  ExecFileSyncOptionsWithStringEncoding,
  ExecSyncOptions,
  ExecSyncOptionsWithBufferEncoding,
  ExecSyncOptionsWithStringEncoding,
  SpawnSyncOptions,
  SpawnSyncOptionsWithBufferEncoding,
  SpawnSyncOptionsWithStringEncoding,
  SpawnSyncReturns,
} from 'node:child_process';

type ChildProcessOptions = SpawnSyncOptions & { encoding?: BufferEncoding | 'buffer' | null };

/** Runs a command like `spawnSync`: resolves with its status and output, never rejects. */
export function spawnAsync(command: string): Promise<SpawnSyncReturns<Buffer>>;
export function spawnAsync(
  command: string,
  options: SpawnSyncOptionsWithStringEncoding,
): Promise<SpawnSyncReturns<string>>;
export function spawnAsync(
  command: string,
  options: SpawnSyncOptionsWithBufferEncoding,
): Promise<SpawnSyncReturns<Buffer>>;
export function spawnAsync(
  command: string,
  options?: SpawnSyncOptions,
): Promise<SpawnSyncReturns<string | Buffer>>;
export function spawnAsync(
  command: string,
  args: ReadonlyArray<string>,
): Promise<SpawnSyncReturns<Buffer>>;
export function spawnAsync(
  command: string,
  args: ReadonlyArray<string>,
  options: SpawnSyncOptionsWithStringEncoding,
): Promise<SpawnSyncReturns<string>>;
export function spawnAsync(
  command: string,
  args: ReadonlyArray<string>,
  options: SpawnSyncOptionsWithBufferEncoding,
): Promise<SpawnSyncReturns<Buffer>>;
export function spawnAsync(
  command: string,
  args?: ReadonlyArray<string>,
  options?: SpawnSyncOptions,
): Promise<SpawnSyncReturns<string | Buffer>>;
export function spawnAsync(
  command: string,
  argsOrOptions?: ReadonlyArray<string> | SpawnSyncOptions,
  maybeOptions?: SpawnSyncOptions,
): Promise<SpawnSyncReturns<string | Buffer>> {
  const args: ReadonlyArray<string> = Array.isArray(argsOrOptions) ? argsOrOptions : [];
  const options: ChildProcessOptions =
    (Array.isArray(argsOrOptions) ? maybeOptions : (argsOrOptions as SpawnSyncOptions)) ?? {};
  const { input, encoding, timeout, killSignal, maxBuffer: _maxBuffer, ...spawnOptions } = options;

  return new Promise((resolve) => {
    const child = spawn(command, args, { ...spawnOptions, stdio: options.stdio ?? 'pipe' });
    const stdout: Array<Buffer> = [];
    const stderr: Array<Buffer> = [];
    let error: Error | undefined;
    let settled = false;
    child.stdout?.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk));
    // Like `spawnSync`, close stdin after writing the input so the child sees end-of-file.
    child.stdin?.on('error', () => {});
    child.stdin?.end(input);

    const timer =
      timeout === undefined || timeout <= 0
        ? undefined
        : setTimeout(() => {
            error = Object.assign(new Error(`spawnSync ${command} ETIMEDOUT`), {
              code: 'ETIMEDOUT',
            });
            child.kill(killSignal ?? 'SIGTERM');
          }, timeout);

    const finish = (status: number | null, signal: NodeJS.Signals | null) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      const decode = (chunks: Array<Buffer>, stream: unknown) => {
        if (!stream) {
          return null;
        }
        const buffer = Buffer.concat(chunks);
        return encoding && encoding !== 'buffer' ? buffer.toString(encoding) : buffer;
      };
      const out = decode(stdout, child.stdout);
      const err = decode(stderr, child.stderr);
      resolve({
        pid: child.pid ?? 0,
        output: [null, out, err],
        stdout: out,
        stderr: err,
        status,
        signal,
        ...(error ? { error } : {}),
      } as SpawnSyncReturns<string | Buffer>);
    };

    child.on('error', (spawnError) => {
      error ??= spawnError;
      // A child that never started emits no `close`.
      if (child.pid === undefined) {
        finish(null, null);
      }
    });
    child.on('close', finish);
  });
}

/** Runs a file like `execFileSync`: resolves with its stdout, rejects when it fails. */
export function execFileAsync(file: string): Promise<Buffer>;
export function execFileAsync(
  file: string,
  options: ExecFileSyncOptionsWithStringEncoding,
): Promise<string>;
export function execFileAsync(
  file: string,
  options: ExecFileSyncOptionsWithBufferEncoding,
): Promise<Buffer>;
export function execFileAsync(
  file: string,
  options?: ExecFileSyncOptions,
): Promise<string | Buffer>;
export function execFileAsync(file: string, args: ReadonlyArray<string>): Promise<Buffer>;
export function execFileAsync(
  file: string,
  args: ReadonlyArray<string>,
  options: ExecFileSyncOptionsWithStringEncoding,
): Promise<string>;
export function execFileAsync(
  file: string,
  args: ReadonlyArray<string>,
  options: ExecFileSyncOptionsWithBufferEncoding,
): Promise<Buffer>;
export function execFileAsync(
  file: string,
  args?: ReadonlyArray<string>,
  options?: ExecFileSyncOptions,
): Promise<string | Buffer>;
export async function execFileAsync(
  file: string,
  argsOrOptions?: ReadonlyArray<string> | ExecFileSyncOptions,
  maybeOptions?: ExecFileSyncOptions,
): Promise<string | Buffer> {
  const args: ReadonlyArray<string> = Array.isArray(argsOrOptions) ? argsOrOptions : [];
  const options =
    (Array.isArray(argsOrOptions) ? maybeOptions : (argsOrOptions as ExecFileSyncOptions)) ?? {};
  const result = await spawnAsync(file, args, options);
  if (result.error) {
    throw Object.assign(result.error, result);
  }
  if (result.status !== 0) {
    const command = [file, ...args].join(' ');
    const stderr = result.stderr ? String(result.stderr) : '';
    throw Object.assign(
      new Error(`Command failed: ${command}${stderr ? `\n${stderr}` : ''}`),
      result,
    );
  }
  return result.stdout;
}

/** Runs a shell command like `execSync`: resolves with its stdout, rejects when it fails. */
export function execAsync(command: string): Promise<Buffer>;
export function execAsync(
  command: string,
  options: ExecSyncOptionsWithStringEncoding,
): Promise<string>;
export function execAsync(
  command: string,
  options: ExecSyncOptionsWithBufferEncoding,
): Promise<Buffer>;
export function execAsync(command: string, options?: ExecSyncOptions): Promise<string | Buffer>;
export function execAsync(command: string, options?: ExecSyncOptions): Promise<string | Buffer> {
  return execFileAsync(command, [], { ...options, shell: options?.shell ?? true });
}
