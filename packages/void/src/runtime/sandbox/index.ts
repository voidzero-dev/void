import type { Files } from '@cloudflare/sandbox';
import { DEFAULT_SANDBOX_IMAGE_NAME } from '@void/deploy-core';
import type { SandboxImageName } from '../../app-names.ts';
import { withoutUnsetOptions } from '../../shared/unset-options.ts';
import { getRawRuntimeEnv } from '../env/raw.ts';
import { requireRuntimeBinding } from '../env/runtime.ts';
import { UsageLimit } from '../limits/index.ts';
import {
  INVALID_SANDBOX_ID_MESSAGE,
  INVALID_SANDBOX_SNAPSHOT_MESSAGE,
  isSandboxId,
  isSandboxSnapshotId,
  SandboxContainer,
  SANDBOX_ID_HEADER,
  SANDBOX_PORT_HEADER,
  validateSandboxOptions,
} from './container.ts';
import type {
  SandboxCapability,
  SandboxInstanceType,
  SandboxOptions,
  SandboxExecOptions,
  SandboxProcessWire,
  SandboxSnapshot,
  SandboxSnapshotOptions,
} from './container.ts';
import { SANDBOX_DEV_UNAVAILABLE_BINDING } from './dev.ts';

// oxlint-disable-next-line import/export -- The resolver misses the sandbox package's conditional exports.
export * from '@cloudflare/sandbox';

// The package's declarations use these two as global types, which an app doesn't have. Without them,
// `new Files(container)` would take anything.
type CloudflareContainer = Container;
type CloudflareFetcher = Fetcher;
declare module '@cloudflare/sandbox' {
  type Container = CloudflareContainer;
  type Fetcher = CloudflareFetcher;
}

export type {
  SandboxImageName,
  SandboxInstanceType,
  SandboxOptions,
  SandboxExecOptions,
  SandboxSnapshot,
  SandboxSnapshotOptions,
};
export const DEFAULT_SANDBOX_ID = 'default';
export const DEFAULT_SANDBOX_BINDING = 'SANDBOX';
export const SANDBOX_SERVICE_BINDING = '__VOID_SANDBOX';
export type VoidSandboxOptions = SandboxOptions & {
  binding?: string | undefined;
  normalizeId?: boolean | undefined;
};
export type SandboxProcess = {
  pid: number;
  isPty: boolean;
  stdin: WritableStream | null;
  stdout: ReadableStream | null;
  stderr: ReadableStream | null;
  readonly exitCode: Promise<number>;
  output(): Promise<ExecOutput>;
  kill(signal?: number): Promise<void>;
  resize(cols: number, rows: number): Promise<void>;
};
export type SandboxFiles = {
  [K in keyof Files]: Files[K] extends (...args: infer A) => Promise<infer R>
    ? (...args: A) => Promise<R>
    : never;
};
export type SandboxClient = {
  exec(argv: Array<string>, options?: SandboxExecOptions): Promise<SandboxProcess>;
  run(argv: Array<string>, options?: SandboxExecOptions): Promise<ExecOutput>;
  files: SandboxFiles;
  fetch(port: number, request: Request): Promise<Response>;
  running(): Promise<boolean>;
  destroy(): Promise<void>;
  /** Snapshots the container's filesystem. Starts the container if it isn't running. */
  snapshot(options?: SandboxSnapshotOptions): Promise<SandboxSnapshot>;
};
type SandboxLimitReason = 'concurrency' | 'runtime_budget' | 'snapshots' | 'instance_type';

export class SandboxLimitError extends UsageLimit {
  override readonly name = 'SandboxLimitError';
  declare readonly reason: SandboxLimitReason;
  constructor(reason: SandboxLimitReason, message?: string) {
    super({ resource: 'sandbox', reason, message: message ?? `Sandbox limit reached: ${reason}` });
  }
}
export class SandboxUnavailableError extends Error {
  override readonly name = 'SandboxUnavailableError';
  constructor(message = 'Managed Sandbox is unavailable on this Void platform.') {
    super(message);
  }
}
let sandboxBindingName = DEFAULT_SANDBOX_BINDING;
export function __setSandboxBindingName(bindingName: string): void {
  sandboxBindingName = bindingName;
}

const SNAPSHOTS_UNSUPPORTED =
  "This Void platform doesn't support Sandbox snapshots. Upgrade it and redeploy.";

function rethrowSandboxError(error: unknown): never {
  // Codes count only at the start. The rest can be text from the app, such as an image name that
  // came with a request.
  const message = (error instanceof Error ? error.message : String(error)).replace(
    /^\w*Error: /,
    '',
  );
  // An older controller rejects the operation or the options.
  if (/^Unsupported Sandbox (operation|option): snapshot/.test(message)) {
    throw new SandboxUnavailableError(SNAPSHOTS_UNSUPPORTED);
  }
  if (/^Unsupported Sandbox option: image\b/.test(message)) {
    throw new SandboxUnavailableError(
      'This Void platform runs one Sandbox image per app. Upgrade it and redeploy.',
    );
  }
  if (/^Unsupported Sandbox option: instanceType/.test(message)) {
    throw new SandboxUnavailableError(
      "This Void platform doesn't support a size for each Sandbox. Upgrade it and redeploy.",
    );
  }
  const sizeLimit = /^VOID_SANDBOX_unavailable: instance_type: (.+)/.exec(message);
  if (sizeLimit) {
    throw new SandboxLimitError('instance_type', sizeLimit[1]);
  }
  const refusal = /^VOID_SANDBOX_unavailable: refused: (.+)/.exec(message);
  if (refusal) {
    throw new SandboxUnavailableError(refusal[1]);
  }
  const snapshotLimit = /^VOID_SANDBOX_snapshots(?:: (.+))?/.exec(message);
  if (snapshotLimit) {
    throw new SandboxLimitError('snapshots', snapshotLimit[1]);
  }
  for (const reason of ['concurrency', 'runtime_budget'] as const) {
    if (message.startsWith(`VOID_SANDBOX_${reason}`)) {
      throw new SandboxLimitError(reason);
    }
  }
  if (message.startsWith('VOID_SANDBOX_snapshot_unavailable')) {
    throw new SandboxUnavailableError(
      "This Sandbox snapshot can't be restored here. It may have been deleted or expired, or belong to another project.",
    );
  }
  if (message.startsWith('VOID_SANDBOX_unavailable: internet_disabled')) {
    throw new SandboxUnavailableError(
      'Sandbox internet access is off on this Void platform. Start the Sandbox without enableInternet.',
    );
  }
  if (message.startsWith('VOID_SANDBOX_unavailable')) {
    throw new SandboxUnavailableError();
  }
  throw error;
}

type EncodedSandboxOptions = { options: unknown; finish(): void };

function encodeOptions(value: unknown): EncodedSandboxOptions {
  if (!value || typeof value !== 'object') {
    return { options: value, finish() {} };
  }
  const { signal, ...options } = value as SandboxExecOptions;
  if (!signal) {
    return { options, finish() {} };
  }
  signal.throwIfAborted();
  let closed = false;
  let remove!: () => void;
  let finish!: () => void;
  const abort = new ReadableStream({
    start(controller) {
      const listener = () => finish();
      remove = () => signal.removeEventListener('abort', listener);
      finish = () => {
        remove();
        if (!closed) {
          closed = true;
          controller.close();
        }
      };
      signal.addEventListener('abort', listener, { once: true });
    },
    cancel() {
      closed = true;
      remove();
    },
  });
  return { options: { ...options, abort }, finish };
}

function client(
  capability: SandboxCapability,
  nativeFetch: (request: Request) => Promise<Response>,
): SandboxClient {
  const call = async (operation: string, args: Array<unknown>): Promise<unknown> => {
    try {
      return await capability.invoke(operation, args);
    } catch (error) {
      rethrowSandboxError(error);
    }
  };
  const callWithOptions = async (
    operation: string,
    args: Array<unknown>,
    index: number,
  ): Promise<unknown> => {
    const encoded = encodeOptions(args[index]);
    args[index] = encoded.options;
    try {
      return await call(operation, args);
    } catch (error) {
      // Admission and validation can fail before the receiver reads the channel.
      encoded.finish();
      throw error;
    }
  };
  const files = new Proxy(Object.create(null) as SandboxFiles, {
    get(_target, method) {
      if (typeof method !== 'string' || method === 'then') {
        return undefined;
      }
      return (...args: Array<unknown>) => {
        const index = method === 'writeFile' || method === 'rename' ? 3 : 2;
        return callWithOptions('files', [method, ...args], index);
      };
    },
  });
  const execute = async (
    argv: Array<string>,
    options?: SandboxExecOptions,
  ): Promise<SandboxProcess> => {
    const wire = (await callWithOptions('exec', [argv, options], 1)) as SandboxProcessWire;
    let exitCode: Promise<number> | undefined;
    let output: Promise<ExecOutput> | undefined;
    const process: SandboxProcess = {
      pid: wire.pid,
      isPty: wire.isPty,
      stdin: wire.stdin,
      stdout: wire.stdout,
      stderr: wire.stderr,
      get exitCode() {
        return (exitCode ??= (async (): Promise<number> => {
          try {
            return (await wire.capability.invoke('exitCode', [])) as number;
          } catch (error) {
            rethrowSandboxError(error);
          }
        })());
      },
      output() {
        return (output ??= (async (): Promise<ExecOutput> => {
          try {
            return await Promise.all([
              wire.stdout ? new Response(wire.stdout).arrayBuffer() : new ArrayBuffer(0),
              wire.stderr ? new Response(wire.stderr).arrayBuffer() : new ArrayBuffer(0),
              process.exitCode,
            ]).then(([stdout, stderr, exitCode]) => ({ stdout, stderr, exitCode }));
          } catch (error) {
            rethrowSandboxError(error);
          }
        })());
      },
      kill: async (signal) => {
        await wire.capability.invoke('kill', [signal]);
      },
      resize: async (cols, rows) => {
        await wire.capability.invoke('resize', [cols, rows]);
      },
    };
    return process;
  };
  return {
    files,
    exec: execute,
    run: async (argv, options) => {
      const process = await execute(argv, options);
      return process.output();
    },
    fetch: async (port, request) => {
      if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
        return (await call('fetch', [port, request])) as Response;
      }
      if (!Number.isInteger(port) || port < 1 || port > 65_535) {
        throw new TypeError('Invalid Sandbox TCP port.');
      }
      const headers = new Headers(request.headers);
      headers.set(SANDBOX_PORT_HEADER, String(port));
      try {
        return await nativeFetch(new Request(request, { headers }));
      } catch (error) {
        rethrowSandboxError(error);
      }
    },
    running: async () => (await call('running', [])) as boolean,
    destroy: async () => {
      await call('destroy', []);
    },
    snapshot: async (options) => (await call('snapshot', [options])) as SandboxSnapshot,
  };
}

/** Generated local/native DO. Managed execution uses the trusted controller. */
export class VoidPlatformSandbox<Env = unknown> extends SandboxContainer<Env> {
  protected override async beforeStart(): Promise<void> {
    const env = this.env as Record<string, unknown>;
    if (env.__PROJECT_ID !== undefined || env.__VOID_PROXY !== undefined) {
      throw new SandboxUnavailableError(
        'Managed Sandboxes require the platform Sandbox controller. Redeploy this application.',
      );
    }
  }
}

/** Resolve a container by name. Starts on the first command, file or port operation. */
export async function getSandbox(
  id: string = DEFAULT_SANDBOX_ID,
  options: VoidSandboxOptions = {},
): Promise<SandboxClient> {
  const { binding = sandboxBindingName, normalizeId = true, ...rest } = options;
  if (typeof normalizeId !== 'boolean') {
    throw new TypeError('Sandbox normalizeId must be a boolean.');
  }
  validateSandboxOptions(rest);
  // Older controllers reject options they don't support, also with the value `undefined`. They run
  // the default image, so `image: 'default'` is omitted.
  const sandboxOptions = withoutUnsetOptions({
    ...rest,
    image: rest.image === DEFAULT_SANDBOX_IMAGE_NAME ? undefined : rest.image,
  });
  if (!isSandboxId(id)) {
    throw new TypeError(INVALID_SANDBOX_ID_MESSAGE);
  }
  if (normalizeId) {
    id = id.toLowerCase();
  }
  const env = getRawRuntimeEnv();
  const service = env[SANDBOX_SERVICE_BINDING] as
    | {
        getSandbox(id: string, options: SandboxOptions): Promise<SandboxCapability>;
        fetch(request: Request): Promise<Response>;
      }
    | undefined;
  if (service) {
    if (binding !== sandboxBindingName) {
      throw new SandboxUnavailableError(`Managed Sandbox binding ${binding} is unavailable.`);
    }
    try {
      const capability = await service.getSandbox(id, sandboxOptions);
      return client(capability, (request) => {
        const headers = new Headers(request.headers);
        headers.set(SANDBOX_ID_HEADER, id);
        return service.fetch(new Request(request, { headers }));
      });
    } catch (error) {
      rethrowSandboxError(error);
    }
  }
  if (env.__PROJECT_ID !== undefined || env.__VOID_PROXY !== undefined) {
    throw new SandboxUnavailableError(
      'This deployment has no managed Sandbox controller. Redeploy this application.',
    );
  }
  const devUnavailable = env[SANDBOX_DEV_UNAVAILABLE_BINDING];
  if (typeof devUnavailable === 'string') {
    throw new SandboxUnavailableError(devUnavailable);
  }
  const stub =
    requireRuntimeBinding<DurableObjectNamespace<VoidPlatformSandbox>>(binding).getByName(id);
  await stub.configure(sandboxOptions);
  return client(stub, (request) => stub.fetch(request));
}
/**
 * Deletes a snapshot this project took. Managed platforms only: a native
 * Worker has no API token to delete with, so there it throws and names the
 * `cf` command. Unused snapshots expire 30 days after their last restore.
 */
export async function deleteSandboxSnapshot(id: string): Promise<void> {
  if (!isSandboxSnapshotId(id)) {
    throw new TypeError(INVALID_SANDBOX_SNAPSHOT_MESSAGE);
  }
  const service = getRawRuntimeEnv()[SANDBOX_SERVICE_BINDING] as
    | { deleteSnapshot(id: string): Promise<void> }
    | undefined;
  if (!service) {
    throw new SandboxUnavailableError(
      `Deleting a Sandbox snapshot needs a Cloudflare API token, so Workers can't do it on native Cloudflare deployments. Run \`cf containers snapshots delete ${id}\`, or let it expire 30 days after its last restore.`,
    );
  }
  try {
    await service.deleteSnapshot(id);
  } catch (error) {
    // The id is valid, so a TypeError here is the RPC's own: an older
    // platform's service has no `deleteSnapshot` method.
    if (error instanceof TypeError) {
      throw new SandboxUnavailableError(SNAPSHOTS_UNSUPPORTED);
    }
    rethrowSandboxError(error);
  }
}

type SandboxFactory = { get: typeof getSandbox };

export const sandbox: SandboxFactory = { get: getSandbox };
