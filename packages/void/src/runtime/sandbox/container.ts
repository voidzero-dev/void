import { Files } from '@cloudflare/sandbox';
import {
  DEFAULT_SANDBOX_IMAGE_NAME,
  DEFAULT_SANDBOX_INSTANCE_TYPE,
  isSandboxInstanceType,
  SANDBOX_INSTANCE_TYPE_RULE,
  sandboxInstanceTypeText,
  sandboxSize,
  sortedSandboxImageNames,
} from '@void/deploy-core';
import type { SandboxInstanceType } from '@void/deploy-core';
import { within } from '@void/deploy-core/async';
import { DurableObject, RpcTarget } from 'cloudflare:workers';
import type { SandboxImageName } from '../../app-names.ts';
import { withoutUnsetOptions } from '../../shared/unset-options.ts';

export type { SandboxInstanceType };
export type SandboxOptions = {
  inactivityTimeoutMs?: number | undefined;
  enableInternet?: boolean | undefined;
  labels?: Record<string, string> | undefined;
  /**
   * The image the container starts from: a name from `sandbox.images` in `void.config.ts`, or
   * `default`. It counts from the next start. A `snapshot` already has its image.
   */
  image?: SandboxImageName | undefined;
  /**
   * How large the container is from its next start: one of Cloudflare's named sizes or your own
   * numbers. Defaults to `sandbox.instanceType` in `void.config.ts`.
   */
  instanceType?: SandboxInstanceType | undefined;
  /**
   * A snapshot id. Container starts restore it instead of the image. With
   * `snapshotOnIdle`, it seeds only the first start.
   */
  snapshot?: string | undefined;
  /**
   * Experimental. Snapshot the container before an idle stop, and restore it
   * on the next start. `destroy()` discards it.
   */
  snapshotOnIdle?: boolean | undefined;
};
/** A container snapshot, as Cloudflare returns it. */
export type SandboxSnapshot = { id: string; size: number; name?: string };
export type SandboxSnapshotOptions = { name?: string | undefined };
export type SandboxExecOptions = ContainerExecOptions & {
  signal?: AbortSignal | undefined;
  pty?: boolean | { cols?: number | undefined; rows?: number | undefined } | undefined;
};
export type SandboxCapability = {
  invoke(operation: string, args: Array<unknown>): Promise<unknown>;
};
export const SANDBOX_PORT_HEADER = 'x-void-sandbox-port';
/** Names the sandbox when a managed app reaches the platform controller over fetch. */
export const SANDBOX_ID_HEADER = 'x-void-sandbox-id';
export type SandboxProcessWire = {
  capability: SandboxCapability;
  pid: number;
  isPty: boolean;
  stdin: WritableStream | null;
  stdout: ReadableStream | null;
  stderr: ReadableStream | null;
};
// The public SDK also supports consumers on workers-types 4.x, which predates
// image selection, abort signals and PTYs on the native Container API.
export type SandboxNativeContainer = Omit<Container, 'start' | 'exec'> & {
  readonly images: Record<string, string>;
  start(
    options: {
      instance: SandboxInstanceType;
      enableInternet: boolean;
      labels?: Record<string, string>;
      entrypoint?: Array<string>;
    } & ({ image: string } | { containerSnapshot: { id: string } }),
  ): void;
  snapshotContainer(options?: SandboxSnapshotOptions): Promise<SandboxSnapshot>;
  exec(
    argv: Array<string>,
    options?: SandboxExecOptions,
  ): Promise<ExecProcess & { isPty?: boolean; resize(cols: number, rows: number): void }>;
};

const OPTIONS = new Set([
  'inactivityTimeoutMs',
  'enableInternet',
  'labels',
  'image',
  'instanceType',
  'snapshot',
  'snapshotOnIdle',
]);
const FILE_OPERATIONS = new Set<keyof Files>([
  'readFile',
  'writeFile',
  'stat',
  'lstat',
  'readDirectory',
  'mkdir',
  'rename',
  'remove',
]);
export const DEFAULT_SANDBOX_INACTIVITY_TIMEOUT_MS: number = 10 * 60 * 1000;

export const INVALID_SANDBOX_ID_MESSAGE = 'Sandbox id must contain between 1 and 63 characters.';
export const INVALID_SANDBOX_SNAPSHOT_MESSAGE = 'Invalid Sandbox snapshot id.';

/** Snapshot ids come from Cloudflare; this only rejects values that can't be one. */
export function isSandboxSnapshotId(id: unknown): id is string {
  return typeof id === 'string' && /^[\w.:-]{1,128}$/.test(id);
}

export function validateSandboxSnapshotOptions(options: unknown): SandboxSnapshotOptions {
  if (options === undefined) {
    return {};
  }
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('Sandbox snapshot options must be an object.');
  }
  const { name, ...rest } = options as SandboxSnapshotOptions;
  if (Object.keys(rest).length > 0) {
    throw new TypeError(`Unsupported Sandbox snapshot option: ${Object.keys(rest)[0]}`);
  }
  if (name !== undefined && (typeof name !== 'string' || name.length === 0 || name.length > 128)) {
    throw new TypeError('Sandbox snapshot name must contain between 1 and 128 characters.');
  }
  return name === undefined ? {} : { name };
}

/** Shared by the SDK and the platform controller, which checks ids apps send it. */
export function isSandboxId(id: string | null): id is string {
  return typeof id === 'string' && id.length > 0 && id.length <= 63;
}

export function validateSandboxOptions(options: SandboxOptions): void {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('Sandbox options must be an object.');
  }
  for (const key of Object.keys(options)) {
    if (!OPTIONS.has(key)) {
      throw new TypeError(`Unsupported Sandbox option: ${key}`);
    }
  }
  if (
    options.inactivityTimeoutMs !== undefined &&
    (!Number.isInteger(options.inactivityTimeoutMs) ||
      options.inactivityTimeoutMs < 1 ||
      options.inactivityTimeoutMs > 6 * 60 * 60 * 1000)
  ) {
    throw new TypeError('Sandbox inactivityTimeoutMs must be an integer between 1 and 21600000.');
  }
  if (options.enableInternet !== undefined && typeof options.enableInternet !== 'boolean') {
    throw new TypeError('Sandbox enableInternet must be a boolean.');
  }
  if (
    options.labels !== undefined &&
    (!options.labels ||
      typeof options.labels !== 'object' ||
      Array.isArray(options.labels) ||
      Object.values(options.labels).some((value) => typeof value !== 'string'))
  ) {
    throw new TypeError('Sandbox labels must be strings.');
  }
  if (options.instanceType !== undefined && !isSandboxInstanceType(options.instanceType)) {
    throw new TypeError(`Sandbox instanceType ${SANDBOX_INSTANCE_TYPE_RULE}`);
  }
  if (options.snapshot !== undefined && !isSandboxSnapshotId(options.snapshot)) {
    throw new TypeError(INVALID_SANDBOX_SNAPSHOT_MESSAGE);
  }
  if (options.image !== undefined) {
    if (typeof options.image !== 'string') {
      throw new TypeError('Sandbox image must be a name from sandbox.images in void.config.ts.');
    }
    if (options.snapshot !== undefined) {
      throw new TypeError(
        'Pass either image or snapshot to getSandbox(), not both. A snapshot already has its image.',
      );
    }
  }
  if (options.snapshotOnIdle !== undefined && typeof options.snapshotOnIdle !== 'boolean') {
    throw new TypeError('Sandbox snapshotOnIdle must be a boolean.');
  }
}

/** `getSandbox()` calls repeat their options; unchanged ones need no write or update. */
function sameSandboxOptions(current: SandboxOptions, next: SandboxOptions): boolean {
  const labels = (options: SandboxOptions) =>
    JSON.stringify(Object.entries(options.labels ?? {}).sort(([a], [b]) => (a < b ? -1 : 1)));
  const size = ({ instanceType }: SandboxOptions) =>
    instanceType && sandboxInstanceTypeText(instanceType);
  return (
    current.inactivityTimeoutMs === next.inactivityTimeoutMs &&
    current.enableInternet === next.enableInternet &&
    current.image === next.image &&
    current.snapshot === next.snapshot &&
    current.snapshotOnIdle === next.snapshotOnIdle &&
    size(current) === size(next) &&
    (current.labels === undefined) === (next.labels === undefined) &&
    labels(current) === labels(next)
  );
}

class ProcessCapability extends RpcTarget {
  #process: ExecProcess & { resize(cols: number, rows: number): void };
  #exited = false;
  #waitForExit: (released: AbortSignal) => Promise<number>;
  // Aborts when the app drops this capability, for example when its request
  // ends, so a wait nobody is listening to stops counting as use.
  #released = new AbortController();
  constructor(
    process: ExecProcess & { resize(cols: number, rows: number): void },
    waitForExit: (released: AbortSignal) => Promise<number>,
  ) {
    super();
    this.#process = process;
    this.#waitForExit = waitForExit;
    void process.exitCode.then(
      () => {
        this.#exited = true;
      },
      () => {
        this.#exited = true;
      },
    );
  }
  async invoke(operation: string, args: Array<unknown>): Promise<unknown> {
    if (!Array.isArray(args)) {
      throw new TypeError('Sandbox arguments must be an array.');
    }
    if (operation === 'exitCode') {
      return this.#waitForExit(this.#released.signal);
    }
    if (operation === 'kill') {
      if (this.#exited) {
        return;
      }
      return this.#process.kill(args[0] as number | undefined);
    }
    if (operation === 'resize') {
      return this.#process.resize(args[0] as number, args[1] as number);
    }
    throw new TypeError(`Unsupported Sandbox process operation: ${operation}`);
  }
  [Symbol.dispose](): void {
    this.#released.abort();
  }
}

type SandboxOperationOptions = {
  options: Record<string, unknown>;
  finish(this: void): void;
};

/**
 * Decode cancellation without trying to serialize an AbortSignal over Workers RPC.
 * Workers RPC keeps explicit `undefined` values, so drop them here: an option set to
 * `undefined` must not override a default such as exec's `/workspace` working directory.
 */
function operationOptions(value: unknown): SandboxOperationOptions {
  const { abort, ...options } = withoutUnsetOptions((value ?? {}) as Record<string, unknown>);
  if (abort === undefined) {
    return { options, finish() {} };
  }
  if (!(abort instanceof ReadableStream)) {
    throw new TypeError('Invalid Sandbox cancellation stream.');
  }
  const controller = new AbortController();
  const reader = abort.getReader();
  let finished = false;
  void reader.read().then(
    () => {
      if (!finished) {
        controller.abort();
      }
    },
    () => {
      if (!finished) {
        controller.abort();
      }
    },
  );
  return {
    options: { ...options, signal: controller.signal },
    finish() {
      finished = true;
      void reader.cancel().catch(() => {});
    },
  };
}

/** Closes a socket that may already be closing or closed. */
function closeQuietly(socket: WebSocket, code?: number, reason?: string): void {
  try {
    if (code === undefined) {
      socket.close();
    } else {
      socket.close(code, reason);
    }
  } catch {
    // Already closed.
  }
}

/** How often a running sandbox checks whether it's idle. */
export const SANDBOX_HEARTBEAT_MS = 30_000;
// Bytes a relayed WebSocket peer may fall behind, beyond the message just sent.
const RELAY_BACKLOG_BYTES = 16 * 1024 * 1024;
const utf8 = new TextEncoder();
const OPTIONS_KEY = '__voidSandboxOptions';
const ACTIVITY_KEY = '__voidSandboxActivity';
// The snapshot `snapshotOnIdle` took before the last idle stop.
const IDLE_SNAPSHOT_KEY = '__voidSandboxIdleSnapshot';
// The same for a named image. Releases up to 1.21 don't read this key, so they can't replace it.
const NAMED_IDLE_SNAPSHOT_KEY = '__voidSandboxNamedIdleSnapshot';
// `seed` is what its files descend from, as in `SEED_KEY`. A deploy can change what an image name
// stands for: a snapshot has its own image, so that doesn't matter.
// `failedDiskMb` is the largest disk it didn't restore on. It may need a larger one.
// `beside` is set while a container of a named image runs: the ID under `IDLE_SNAPSHOT_KEY` when it
// started. If that ID has changed, 1.21 has saved a container since, and this copy can be outdated.
type SandboxIdleSnapshot = {
  id: string;
  seed?: string;
  /** The controller recorded the actual image of a seeded copy, unlike 1.21. */
  imageRecorded?: true;
  failedDiskMb?: number;
  beside?: string | null;
};
type SandboxSavedCopy = { key: string; saved: SandboxIdleSnapshot };
// What the running container started from: a `snapshot` id, `image/<name>`, or nothing for the
// default image. The options can change while it runs; an idle snapshot descends from this one.
// Releases up to 1.21 compare it with their `snapshot` option. No snapshot id has a slash, so they
// never restore a named image's files as the default's, and each of their starts resets it.
const SEED_KEY = '__voidSandboxSeed';
const IMAGE_SEED = 'image/';
// Snapshots this sandbox doesn't use, to discard after the next save or stop.
const DISCARD_KEY = '__voidSandboxDiscard';
// Whether output the app reads counts as use, as well as what holds the
// sandbox. Off until it's known that Workers RPC sends a process's output
// only as the app reads it, rather than pumping it regardless.
const OUTPUT_IS_ACTIVITY = false;

/** What a container starts from. `image` is the reference, unknown for a snapshot on native. */
type SandboxStartSource = {
  image?: string | undefined;
  snapshot?: { id: string; copy?: SandboxSavedCopy };
};

/** The images a deployment lists: each name's reference. */
export type SandboxImageReferences = Readonly<Record<string, string>>;

// How long to wait for Cloudflare's reason once a start has failed.
const REFUSAL_TIMEOUT_MS = 5000;
// How long to wait for Cloudflare to confirm that a container stopped.
const STOP_TIMEOUT_MS = 30_000;
// How long a start waits for a snapshot of the container before it.
const SAVE_TIMEOUT_MS = 30_000;
/** An error the SDK turns into `SandboxUnavailableError`, with this message. */
const refused = (message: string) => new Error(`VOID_SANDBOX_unavailable: refused: ${message}`);
class UnconfirmedStopError extends Error {
  constructor() {
    super(
      `VOID_SANDBOX_unavailable: refused: Cloudflare didn't confirm within ${STOP_TIMEOUT_MS / 1000} seconds that this Sandbox stopped. Try again.`,
    );
  }
}

/** Why the run of a process ended, if the lifecycle stopped it before the process exited. */
type SandboxProcessExit = { failure?: Error | undefined };

/**
 * One run of the container. It begins with its start, or with a container that
 * outlived its Durable Object, and it's over as soon as a stop begins.
 *
 * Answers can arrive after that, when a later run may already own the
 * container. So whatever acts for a run calls `check()` after each wait, right
 * before it writes storage or touches the container.
 */
export class SandboxRun {
  /** Settles when its start is done. Unset until an operation needs it. */
  ready?: Promise<void>;
  starting = false;
  over = false;
  /** Why the lifecycle stopped it, which its processes report. */
  failure?: Error;

  check(): void {
    if (this.over) {
      throw this.failure ?? refused('This Sandbox stopped before the operation ran. Try again.');
    }
  }
}

/** Calls `done` once the body is read to the end, fails or is cancelled. */
function untilBodyEnds(response: Response & { body: ReadableStream }, done: () => void): Response {
  const reader = response.body.getReader();
  return new Response(
    new ReadableStream(
      {
        pull: async (controller) => {
          try {
            const chunk = await reader.read();
            if (chunk.done) {
              done();
              controller.close();
            } else {
              controller.enqueue(chunk.value);
            }
          } catch (error) {
            done();
            controller.error(error);
          }
        },
        cancel: async (reason) => {
          done();
          await reader.cancel(reason);
        },
      },
      { highWaterMark: 0 },
    ),
    response,
  );
}

/**
 * The files of an idle sandbox, being saved. This goes on when the run ends, and
 * the next start waits for it. Only a `destroy()` drops it.
 *
 * One copy always works: the new one is on the discard list until the sandbox
 * points to it, and only then the last one goes on that list instead.
 */
export type SandboxIdleSave = {
  /** The last saved copy, which this one replaces. */
  replaces?: string | undefined;
  /** The new copy, once it's taken. */
  copy?: string;
  done: Promise<void>;
};

/**
 * Shared Sandbox lifecycle, used by native Workers and the platform controller.
 *
 * - **One at a time**: a `SandboxRun` lasts from a start until a stop begins.
 *   Stops run one after another, and a start waits for the one before it. A
 *   run that's over changes nothing anymore, except to finish saving its files.
 * - **In use**: every operation, process wait, response body, stdin write and
 *   WebSocket takes a hold (`#hold`) and releases it on every exit path,
 *   including the app dropping it. Process output does not count.
 * - **Idle**: no hold is open and `inactivityTimeoutMs` has passed since the
 *   last one began or ended (`#idle`). The alarm stops idle sandboxes, taking
 *   a snapshot first with `snapshotOnIdle`.
 * - **Persisted**: the last activity time, written at startup and by the
 *   alarm, which renews it while a hold is open. Holds never wait on storage.
 *
 * Subclasses add admission through `beforeStart`, `afterStart`, `beforeUse`,
 * `heartbeat` and `stopped`, and snapshot ownership through `allowSnapshot`,
 * `takeSnapshot` and `discardSnapshot`.
 */
export class SandboxContainer<Env = unknown> extends DurableObject<Env> {
  /** The size of a run whose options don't pick one. */
  protected instanceType: SandboxInstanceType = DEFAULT_SANDBOX_INSTANCE_TYPE;
  /** The current run. */
  protected run: SandboxRun = new SandboxRun();
  // The last stop, while it's in progress or once it failed. `running` turns
  // false before a stop is done, so a start waits for it, and finishes one that failed.
  #stopping: Promise<void> | undefined;
  #saving: SandboxIdleSave | undefined;
  #options: SandboxOptions = {};
  // The options the current start began with. `configure()` can change them while it waits,
  // and those count from the next start.
  #startOptions: SandboxOptions = {};
  #ready: Promise<void>;
  #holds = 0;
  #lastActivity: number | undefined;
  #savedActivity: number | undefined;
  #seed: string | undefined;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#ready = ctx.blockConcurrencyWhile(async () => {
      const [options, seed, activity] = await Promise.all([
        ctx.storage.get<SandboxOptions>(OPTIONS_KEY),
        ctx.storage.get<string>(SEED_KEY),
        ctx.storage.get<unknown>(ACTIVITY_KEY),
      ]);
      this.#options = options ?? {};
      this.#seed = seed;
      // After a restart the stored time is the best record of use: the alarm
      // saves the time while anything holds the sandbox, so it trails the
      // lost one by at most one alarm. A restart has ended every hold.
      // Controllers before the shared lifecycle stored `{ lastActivity }`; a
      // promoted controller keeps that storage. Rewrite it on the next alarm.
      this.#lastActivity =
        typeof activity === 'number'
          ? activity
          : typeof (activity as { lastActivity?: unknown } | undefined)?.lastActivity === 'number'
            ? (activity as { lastActivity: number }).lastActivity
            : undefined;
      this.#savedActivity = typeof activity === 'number' ? activity : undefined;
      // Inactivity timeouts are not retained across Durable Object restarts.
      if (this.container.running) {
        await this.container.setInactivityTimeout(this.#backstopMs);
      }
    });
  }

  protected get container(): SandboxNativeContainer {
    if (!this.ctx.container) {
      throw new Error('Sandbox container binding is missing.');
    }
    return this.ctx.container;
  }

  async configure(options: SandboxOptions): Promise<void> {
    validateSandboxOptions(options);
    await this.#ready;
    this.#checkImage(options.image);
    if (sameSandboxOptions(this.#options, options)) {
      return;
    }
    this.#options = { ...options };
    await this.ctx.storage.put(OPTIONS_KEY, this.#options);
    if (this.container.running) {
      await this.container.setInactivityTimeout(this.#backstopMs);
    }
  }

  protected get inactivityTimeoutMs(): number {
    return this.#options.inactivityTimeoutMs ?? DEFAULT_SANDBOX_INACTIVITY_TIMEOUT_MS;
  }
  // Cloudflare's own inactivity timeout only backs up the alarm, which
  // decides when a sandbox is idle.
  get #backstopMs(): number {
    return this.inactivityTimeoutMs + 2 * SANDBOX_HEARTBEAT_MS;
  }

  // Lifecycle hooks. Each runs inside the shared lifecycle; a rejection stops
  // the sandbox. `run` is theirs when they're called, and can be over after a wait.
  protected async beforeStart(): Promise<void> {}
  protected async afterStart(): Promise<void> {}
  protected async beforeUse(): Promise<void> {}
  /** Runs on every alarm while the sandbox is running and in use. */
  protected async heartbeat(): Promise<void> {}
  protected async stopped(): Promise<void> {}
  /** Whether this sandbox may restore the snapshot, with its image's reference where known. */
  protected async allowSnapshot(
    _id: string,
    _mode?: 'inspect',
  ): Promise<{ image?: string } | null> {
    return {};
  }
  /** `save` is set for an idle snapshot. */
  protected async takeSnapshot(
    options: SandboxSnapshotOptions,
    save?: SandboxIdleSave,
  ): Promise<SandboxSnapshot> {
    const { id, size, name } = await this.container.snapshotContainer(options);
    if (save) {
      save.copy = id;
      await this.#setDiscards([...(await this.#discards()), id]);
    }
    return { id, size, ...(name === undefined ? {} : { name }) };
  }
  /** Deletes an idle snapshot that was replaced or destroyed, where the runtime can. */
  protected async discardSnapshot(_id: string): Promise<void> {}

  protected async armAlarm(): Promise<void> {
    await this.ctx.storage.setAlarm(Date.now() + SANDBOX_HEARTBEAT_MS);
  }
  /** Stops a run, failing waits on its processes with `error`. */
  protected async fail(run: SandboxRun, error: unknown): Promise<void> {
    if (!run.over) {
      run.failure = error instanceof Error ? error : new Error('VOID_SANDBOX_unavailable');
      await this.#stop().catch(() => {});
    }
  }

  #hold(): () => void {
    this.#holds++;
    this.#lastActivity = Date.now();
    let held = true;
    return () => {
      if (held) {
        held = false;
        this.#holds--;
        this.#lastActivity = Date.now();
      }
    };
  }
  async #saveActivity(): Promise<void> {
    if (this.#lastActivity !== this.#savedActivity) {
      this.#savedActivity = this.#lastActivity;
      await this.ctx.storage.put(ACTIVITY_KEY, this.#lastActivity);
    }
  }
  #idle(): boolean {
    this.#lastActivity ??= Date.now();
    return this.#holds === 0 && Date.now() >= this.#lastActivity + this.inactivityTimeoutMs;
  }

  /** Holds while each stdin write, close or abort is pending. */
  #holdWrites(stream: WritableStream): WritableStream {
    const writer = stream.getWriter();
    const held = async (operation: () => Promise<void>) => {
      const release = this.#hold();
      try {
        await operation();
      } finally {
        release();
      }
    };
    return new WritableStream({
      write: (chunk) => held(() => writer.write(chunk)),
      close: () => held(() => writer.close()),
      abort: (reason) => held(() => writer.abort(reason)),
    });
  }
  /** Counts each chunk of output the app reads as use. */
  #countReads(stream: ReadableStream): ReadableStream {
    return stream.pipeThrough(
      new TransformStream({
        transform: (chunk, controller) => {
          this.#lastActivity = Date.now();
          controller.enqueue(chunk);
        },
      }),
    );
  }
  /**
   * Relays an accepted socket, holding the sandbox until either side ends.
   * Workers can't pause an accepted socket, so a peer that reads more slowly
   * than the other side sends is disconnected once it falls
   * `RELAY_BACKLOG_BYTES` behind, instead of buffering in this isolate.
   */
  #relay(upstream: WebSocket, release: () => void): WebSocket {
    const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
    let open = true;
    // Ends both sides once: answers the side that closed, which compatibility
    // dates before automatic close replies need, and passes the close on.
    const end = (from: WebSocket, to: WebSocket, code: number, reason: string) => {
      if (!open) {
        return;
      }
      open = false;
      try {
        // 1005, 1006 and 1015 describe a close and can't be sent in one.
        // 1006 and 1015 mean the connection failed, which the peer sees as 1011.
        if (code === 1005) {
          closeQuietly(from);
          closeQuietly(to);
        } else if (code === 1006 || code === 1015) {
          closeQuietly(to, 1011, 'Sandbox WebSocket closed abnormally.');
        } else {
          closeQuietly(from, code, reason);
          closeQuietly(to, code, reason);
        }
      } finally {
        release();
      }
    };
    for (const [from, to] of [
      [server, upstream],
      [upstream, server],
    ] as const) {
      from.binaryType = 'arraybuffer';
      from.accept();
      from.addEventListener('message', (event) => {
        if (!open) {
          return;
        }
        const data = event.data as string | ArrayBuffer;
        to.send(data);
        // The backlog includes the frame just sent. Measure it only near the
        // limit, since encoding every text frame costs a copy.
        if (to.bufferedAmount <= RELAY_BACKLOG_BYTES) {
          return;
        }
        const size = typeof data === 'string' ? utf8.encode(data).byteLength : data.byteLength;
        if (to.bufferedAmount - size > RELAY_BACKLOG_BYTES) {
          end(from, to, 1013, 'Sandbox WebSocket peer is too slow.');
        }
      });
      from.addEventListener('close', (event) => end(from, to, event.code, event.reason));
      from.addEventListener('error', () => end(from, to, 1011, 'Sandbox WebSocket failed.'));
    }
    return client;
  }

  // WebSockets must travel through DO fetch, since RPC cannot serialize them.
  async fetch(request: Request): Promise<Response> {
    const value = request.headers.get(SANDBOX_PORT_HEADER);
    if (!value || !/^\d+$/.test(value)) {
      return new Response('Invalid Sandbox TCP port.', { status: 400 });
    }
    const port = Number(value);
    if (!Number.isInteger(port) || port < 1 || port > 65_535) {
      return new Response('Invalid Sandbox TCP port.', { status: 400 });
    }
    const headers = new Headers(request.headers);
    headers.delete(SANDBOX_PORT_HEADER);
    const release = this.#hold();
    let response: Response;
    try {
      await this.ensureRunning();
      response = await this.container.getTcpPort(port).fetch(new Request(request, { headers }));
    } catch (error) {
      release();
      throw error;
    }
    if (response.webSocket) {
      return new Response(null, {
        status: 101,
        headers: response.headers,
        webSocket: this.#relay(response.webSocket, release),
      });
    }
    if (!response.body) {
      release();
      return response;
    }
    return untilBodyEnds(response as Response & { body: ReadableStream }, release);
  }

  /** Native abort listeners must be detached as soon as a process exits. */
  protected async execProcess(
    argv: Array<string>,
    options: SandboxExecOptions = {},
  ): Promise<ExecProcess & { isPty?: boolean; resize(cols: number, rows: number): void }> {
    const { signal, ...nativeOptions } = options;
    if (!signal) {
      return this.container.exec(argv, nativeOptions);
    }
    const controller = new AbortController();
    const abort = () => controller.abort();
    if (signal.aborted) {
      abort();
    } else {
      signal.addEventListener('abort', abort, { once: true });
    }
    const finish = () => signal.removeEventListener('abort', abort);
    try {
      const process = await this.container.exec(argv, {
        ...nativeOptions,
        signal: controller.signal,
      });
      void process.exitCode.then(finish, finish);
      return process;
    } catch (error) {
      finish();
      throw error;
    }
  }

  protected async initializationOutput(
    argv: Array<string>,
    options: SandboxExecOptions,
    timeoutMs: number,
  ): Promise<ExecOutput> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const finish = () => clearTimeout(timer);
    try {
      const process = await this.execProcess(argv, { ...options, signal: controller.signal });
      void process.exitCode.then(finish, finish);
      return await process.output();
    } finally {
      finish();
    }
  }
  protected async initialize(): Promise<void> {
    // exec waits for boot readiness; `running` alone is true before boot finishes.
    const result = await this.initializationOutput(['sh', '-c', 'mkdir -p /workspace'], {}, 60_000);
    if (result.exitCode !== 0) {
      throw new Error('Sandbox workspace initialization failed.');
    }
  }
  protected entrypoint(_image: string | undefined): Array<string> | undefined {
    return undefined;
  }
  /** Whether the container starts with internet access. */
  protected get enableInternet(): boolean {
    return this.#startOptions.enableInternet ?? false;
  }
  /** The size the container starts at. */
  protected get startInstanceType(): SandboxInstanceType {
    return this.#startOptions.instanceType ?? this.instanceType;
  }
  /** What the container's `start()` takes for an image this deployment lists. */
  protected startImage(name: string): string {
    return this.container.images[name];
  }
  /** The images this deployment lists. */
  protected get images(): SandboxImageReferences {
    return this.container.images;
  }
  /** What this start's files descend from, as in `SEED_KEY`. The default has none however it's written. */
  get #startSeed(): string | undefined {
    const { image = DEFAULT_SANDBOX_IMAGE_NAME, snapshot } = this.#startOptions;
    return snapshot ?? (image === DEFAULT_SANDBOX_IMAGE_NAME ? undefined : IMAGE_SEED + image);
  }
  #checkImage(name: string = DEFAULT_SANDBOX_IMAGE_NAME): void {
    const { images } = this;
    if (name !== DEFAULT_SANDBOX_IMAGE_NAME && !Object.hasOwn(images, name)) {
      const names = sortedSandboxImageNames(images);
      const last = names.pop();
      throw new TypeError(
        `Unknown Sandbox image ${JSON.stringify(name)}. This deployment lists ${names.length ? `${names.join(', ')} and ` : ''}${last}. Add it to sandbox.images in void.config.ts.`,
      );
    }
  }
  /** Runs before the container starts, with its image's reference where that's known. */
  protected async beforeBoot(_image: string | undefined): Promise<void> {}

  /** Resolves with the run once its container is ready. */
  protected async ensureRunning(): Promise<SandboxRun> {
    if (this.run.ready && !this.run.starting && !this.container.running) {
      // The container stopped by itself.
      this.#endRun();
    }
    const { run } = this;
    run.ready ??= this.#start(run, this.#stopping);
    await run.ready;
    run.check();
    await this.beforeUse();
    run.check();
    return run;
  }
  /**
   * What a start uses: a snapshot, or the image the app names. With
   * `snapshotOnIdle`, the last idle snapshot wins when it descends from the
   * current `snapshot` option, which then only seeds the first start, and from
   * the image the app names, whatever a deploy did to that image since. One
   * from another `snapshot` or image, or that isn't allowed now, is skipped but
   * kept: the next idle stop replaces it, and `getSandbox()` calls that pass
   * other options in between don't lose it. One that needs a larger disk
   * refuses the start.
   */
  async #startSource(diskMb: number): Promise<SandboxStartSource> {
    const { image: name, snapshot: explicit, snapshotOnIdle } = this.#startOptions;
    // A deploy can have changed the list since `configure()` checked the name.
    this.#checkImage(name);
    const seed = this.#startSeed;
    const copy = snapshotOnIdle
      ? (await this.#savedCopies()).find(({ saved }) => saved.seed === seed)
      : undefined;
    if (copy) {
      const { id, failedDiskMb = 0 } = copy.saved;
      const allowed = await this.allowSnapshot(id);
      if (allowed) {
        // Cloudflare takes up to a minute to say so again.
        if (diskMb <= failedDiskMb) {
          throw this.#diskTooSmall(diskMb);
        }
        // 1.21 records the default image for every snapshot. If it may have taken this one, use the
        // image of its seed instead.
        const maybeFrom121 =
          copy.key === IDLE_SNAPSHOT_KEY && seed !== undefined && !copy.saved.imageRecorded;
        const { image } =
          (maybeFrom121 && (await this.#seedSource(name, explicit, 'inspect'))) || allowed;
        return { image, snapshot: { id, copy } };
      }
    }
    const source = await this.#seedSource(name, explicit);
    if (!source) {
      throw new Error('VOID_SANDBOX_snapshot_unavailable');
    }
    return source;
  }
  /** What a start without saved files uses, or null when its snapshot isn't available. */
  async #seedSource(
    name: string | undefined,
    explicit: string | undefined,
    mode?: 'inspect',
  ): Promise<SandboxStartSource | null> {
    if (!explicit) {
      return { image: this.images[name ?? DEFAULT_SANDBOX_IMAGE_NAME] };
    }
    const allowed = await this.allowSnapshot(explicit, mode);
    return allowed && { image: allowed.image, snapshot: { id: explicit } };
  }
  async #boot(run: SandboxRun, source: SandboxStartSource | undefined): Promise<void> {
    run.check();
    if (source && !this.container.running) {
      const { image: name = DEFAULT_SANDBOX_IMAGE_NAME, labels } = this.#startOptions;
      const entrypoint = this.entrypoint(source.image);
      this.container.start({
        ...(source.snapshot
          ? { containerSnapshot: { id: source.snapshot.id } }
          : { image: this.startImage(name) }),
        instance: this.startInstanceType,
        enableInternet: this.enableInternet,
        labels,
        ...(entrypoint ? { entrypoint } : {}),
      });
    }
    // Startup returns before the VM is ready. Retain it while initialization
    // waits for boot; setting the timeout afterwards can lose the VM first.
    await this.container.setInactivityTimeout(this.#backstopMs);
    await this.initialize();
  }
  async #startContainer(run: SandboxRun): Promise<void> {
    const seed = this.#startSeed;
    const { diskMb } = sandboxSize(this.startInstanceType);
    const source = this.container.running ? undefined : await this.#startSource(diskMb);
    run.check();
    if (source && this.#seed !== seed) {
      this.#seed = seed;
      await (seed === undefined
        ? this.ctx.storage.delete(SEED_KEY)
        : this.ctx.storage.put(SEED_KEY, seed));
    }
    if (source) {
      await this.#noteNamedCopy(seed, run);
      run.check();
      await this.beforeBoot(source.image);
    }
    const snapshot = source?.snapshot;
    try {
      await this.#boot(run, source);
    } catch (error) {
      run.check();
      if (this.container.running) {
        // It came up, and failed later, such as in initialization.
        throw snapshot?.copy ? this.#notRestored(error) : error;
      }
      const reason = await this.#refusalReason();
      run.check();
      // Only a copy that's gone gives way to an empty sandbox. Any other
      // failure keeps the saved files, and says how to go on without them.
      if (snapshot?.copy && reason && /snapshot .*not found/i.test(reason)) {
        console.warn('[void/sandbox] the saved files are gone; starting without them', reason);
        await this.#forgetSavedCopies([snapshot.copy]);
        await this.#retryDiscards();
        return this.#startContainer(run);
      }
      console.error('[void/sandbox] the container did not start', reason ?? error);
      if (reason && /exceeds account limits/i.test(reason)) {
        throw new Error(`VOID_SANDBOX_unavailable: instance_type: ${reason}`, { cause: error });
      }
      if (reason && /capacity/i.test(reason)) {
        throw refused(reason);
      }
      if (snapshot && reason && /disk too small/i.test(reason)) {
        if (snapshot.copy) {
          const { key, saved } = snapshot.copy;
          await this.ctx.storage.put(key, { ...saved, failedDiskMb: diskMb });
          throw this.#diskTooSmall(diskMb);
        }
        throw refused(
          `This snapshot needs more than ${diskMb / 1000} GB of disk. Ask for a larger instanceType.`,
        );
      }
      if (snapshot?.copy) {
        throw this.#notRestored(reason);
      }
      if (snapshot) {
        throw new Error('VOID_SANDBOX_snapshot_unavailable', { cause: error });
      }
      throw reason ? new Error(reason, { cause: error }) : error;
    }
  }
  /** The files are safe, but a start that keeps failing needs a way out. */
  #notRestored(cause: unknown): Error {
    const reason = cause instanceof Error ? cause.message : cause;
    const detail =
      reason && !String(reason).includes('VOID_SANDBOX_')
        ? ` (${String(reason).replace(/\.$/, '')})`
        : '';
    return refused(
      `The files this Sandbox saved didn't restore${detail}. They stay saved. Try again, or call destroy() to start empty.`,
    );
  }
  #diskTooSmall(diskMb: number): Error {
    return refused(
      `The files this Sandbox saved need more than ${diskMb / 1000} GB of disk. They stay saved. Ask for a larger instanceType, or call destroy() to start empty.`,
    );
  }
  /**
   * Why Cloudflare refused a start. Only `monitor()` says, also when it's called
   * after the container stopped. A call while the container runs would keep this
   * Durable Object in memory. The local runtime has no reason to give.
   */
  async #refusalReason(): Promise<string | undefined> {
    try {
      await within({ ms: REFUSAL_TIMEOUT_MS }, async () => this.container.monitor());
      return undefined;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return /monitor\(\)|timed out/i.test(message) ? undefined : message;
    }
  }
  async #start(run: SandboxRun, previous: Promise<void> | undefined): Promise<void> {
    run.starting = true;
    try {
      await this.#ready;
      await previous?.catch(async (error: unknown) => {
        if (error instanceof UnconfirmedStopError && this.container.running) {
          throw error;
        }
        return this.#queueStop();
      });
      await this.#finishSave();
      run.check();
      this.#startOptions = this.#options;
      await this.beforeStart();
      await this.#startContainer(run);
      run.check();
      await this.afterStart();
      run.check();
      this.#lastActivity = Date.now();
      await this.#saveActivity();
      await this.armAlarm();
    } catch (error) {
      run.check();
      // Readiness, admission and initialization must all succeed before use.
      const stopped = this.#stop().catch(() => {});
      // Cloudflare already had its time to confirm a stop, so the app doesn't wait for another.
      if (!(error instanceof UnconfirmedStopError)) {
        await stopped;
      }
      throw error;
    } finally {
      run.starting = false;
    }
  }

  destroy(): Promise<void> {
    return this.#stop();
  }
  #endRun(): void {
    this.run.over = true;
    this.run = new SandboxRun();
  }
  #stop(options?: { discardFiles?: boolean }): Promise<void> {
    this.#endRun();
    if (options?.discardFiles) {
      this.#saving = undefined;
    }
    return this.#queueStop(options);
  }
  /** Stops the container, after a stop already in progress. */
  #queueStop({ discardFiles = false }: { discardFiles?: boolean } = {}): Promise<void> {
    const previous = this.#stopping;
    const stopping = (async () => {
      if (discardFiles) {
        // First, so they can't come back when the stop fails halfway.
        await this.#forgetSavedCopies(await this.#savedCopies());
      }
      await previous?.catch(() => {});
      await this.stopContainer();
      await this.#noteNamedCopy();
      await this.stopped();
      this.#lastActivity = undefined;
      this.#savedActivity = undefined;
      await this.ctx.storage.delete(ACTIVITY_KEY);
      await this.#retryDiscards();
      if ((await this.#discards()).length === 0) {
        await this.ctx.storage.deleteAlarm();
      }
    })();
    this.#stopping = stopping;
    void stopping.then(
      () => {
        if (this.#stopping === stopping) {
          this.#stopping = undefined;
        }
      },
      () => {},
    );
    return stopping;
  }
  protected async stopContainer(): Promise<void> {
    if (this.container.running) {
      const reason = () => new UnconfirmedStopError();
      await within({ ms: STOP_TIMEOUT_MS, reason }, async () => this.container.destroy());
    }
    if (this.container.running) {
      throw new Error('VOID_SANDBOX_unavailable');
    }
  }

  /** Keeps one idle snapshot per sandbox. A failed snapshot keeps the previous one. */
  async #snapshotBeforeIdleStop(run: SandboxRun): Promise<void> {
    const save: SandboxIdleSave = { done: Promise.resolve() };
    this.#saving = save;
    save.done = this.#saveFiles(run, save)
      .catch((error: unknown) => {
        console.warn('[void/sandbox] idle snapshot failed; stopping without one', error);
      })
      .finally(() => {
        if (this.#saving === save) {
          this.#saving = undefined;
        }
      });
    await save.done;
    // Right away: until it's gone, the last copy counts toward the project's limits, and the
    // next save of another sandbox can be refused.
    await this.#retryDiscards();
  }
  async #saveFiles(run: SandboxRun, save: SandboxIdleSave): Promise<void> {
    await this.#retryDiscards();
    const last = await this.#savedCopies();
    run.check();
    const seed = this.#seed;
    save.replaces = (last.find(({ saved }) => saved.seed === seed) ?? last[0])?.saved.id;
    try {
      const { id } = await this.takeSnapshot({ name: 'void-idle' }, save);
      const discards = (await this.#discards()).filter((discard) => discard !== id);
      if (this.#saving === save) {
        const target = seed?.startsWith(IMAGE_SEED) ? NAMED_IDLE_SNAPSHOT_KEY : IDLE_SNAPSHOT_KEY;
        const copy: SandboxIdleSnapshot = seed === undefined ? { id } : { id, seed };
        // This save clears the default copy. A write may still cancel the stop,
        // so keep watching for a 1.21 save until stopContainer() succeeds.
        if (target === NAMED_IDLE_SNAPSHOT_KEY) {
          copy.beside = null;
        } else if (seed !== undefined) {
          copy.imageRecorded = true;
        }
        await Promise.all([
          this.ctx.storage.put(target, copy),
          ...last.flatMap(({ key }) => (key === target ? [] : this.ctx.storage.delete(key))),
          this.#setDiscards([...discards, ...last.map(({ saved }) => saved.id)]),
        ]);
      }
    } finally {
      if (this.#saving !== save && save.copy) {
        // Again: a stop may have tried before the platform recorded it.
        await this.#setDiscards([...(await this.#discards()), save.copy]);
      }
    }
  }
  /** Waits for the save of an earlier run. */
  async #finishSave(): Promise<void> {
    const save = this.#saving;
    if (!save) {
      return;
    }
    await within({ ms: SAVE_TIMEOUT_MS }, async () => save.done).catch(async () => {
      if (save.copy) {
        // The platform is recording it, which has limits of its own.
        return save.done;
      }
      // Cloudflare never answered, so the last saved copy stays.
      this.#saving = undefined;
    });
  }

  /**
   * The saved files, normally one copy: a save replaces the last one, whatever
   * image that came from. After a downgrade to 1.21 and an upgrade there can be two,
   * one for the default and one for a named image.
   */
  async #savedCopies(): Promise<Array<SandboxSavedCopy>> {
    const [idle, named] = await Promise.all([
      this.ctx.storage.get<SandboxIdleSnapshot>(IDLE_SNAPSHOT_KEY),
      this.ctx.storage.get<SandboxIdleSnapshot>(NAMED_IDLE_SNAPSHOT_KEY),
    ]);
    const copies = [
      ...(idle ? [{ key: IDLE_SNAPSHOT_KEY, saved: idle }] : []),
      ...(named ? [{ key: NAMED_IDLE_SNAPSHOT_KEY, saved: named }] : []),
    ];
    if (named?.beside !== undefined && named.beside !== (idle?.id ?? null)) {
      await this.#forgetSavedCopies(copies.splice(-1));
    }
    return copies;
  }
  /**
   * Sets `beside` on the named image's copy if a container with that seed starts, or removes it.
   * `#savedCopies()` compares the previous value first, and discards an outdated copy.
   */
  async #noteNamedCopy(seed?: string, run?: SandboxRun): Promise<void> {
    const copies = await this.#savedCopies();
    run?.check();
    const idle = copies.find(({ key }) => key === IDLE_SNAPSHOT_KEY)?.saved;
    const named = copies.find(({ key }) => key === NAMED_IDLE_SNAPSHOT_KEY)?.saved;
    if (named) {
      const { beside, ...copy } = named;
      const now = named.seed === seed ? (idle?.id ?? null) : undefined;
      if (beside !== now) {
        await this.ctx.storage.put(NAMED_IDLE_SNAPSHOT_KEY, {
          ...copy,
          ...(now !== undefined && { beside: now }),
        } satisfies SandboxIdleSnapshot);
      }
    }
  }
  /** Stops restoring these. The next `#retryDiscards()` discards them. */
  async #forgetSavedCopies(copies: ReadonlyArray<SandboxSavedCopy>): Promise<void> {
    if (copies.length) {
      const discards = await this.#discards();
      await Promise.all([
        ...copies.map(({ key }) => this.ctx.storage.delete(key)),
        this.#setDiscards([...discards, ...copies.map(({ saved }) => saved.id)]),
      ]);
    }
  }

  async #discards(): Promise<Array<string>> {
    return (await this.ctx.storage.get<Array<string>>(DISCARD_KEY)) ?? [];
  }
  async #setDiscards(ids: Array<string>): Promise<void> {
    await (ids.length
      ? this.ctx.storage.put(DISCARD_KEY, [...new Set(ids)])
      : this.ctx.storage.delete(DISCARD_KEY));
  }
  /**
   * Discards the snapshots this sandbox doesn't use. Each stays on the list until
   * that's done, so one the runtime can't discard now, or a restart in between,
   * doesn't leave it counting toward the platform's limits.
   */
  async #retryDiscards(): Promise<void> {
    const discards = await this.#discards();
    if (!discards.length) {
      return;
    }
    // The sandbox may be about to point to the copy it's saving.
    const due = discards.filter((id) => id !== this.#saving?.copy);
    // A stopped sandbox may never run again. Keep a retry scheduled across the RPC.
    await this.armAlarm();
    for (const id of due) {
      try {
        await this.discardSnapshot(id);
        await this.#setDiscards((await this.#discards()).filter((discard) => discard !== id));
      } catch (error) {
        console.warn('[void/sandbox] snapshot discard failed; retrying later', error);
      }
    }
  }

  async alarm(): Promise<void> {
    await this.#ready;
    const { run } = this;
    try {
      // A start owns the container until it finishes or fails; boot and
      // initialization can outlast a heartbeat, and admission isn't done yet.
      if (run.starting) {
        return;
      }
      if (this.#stopping || !this.container.running) {
        // Finish a stop that failed, or clean up after a container that stopped.
        await this.#stop();
        return;
      }
      if (this.#idle()) {
        if (this.#options.snapshotOnIdle) {
          const lastActivity = this.#lastActivity;
          await this.#snapshotBeforeIdleStop(run);
          // A write can finish and the sandbox go idle again while the snapshot commits.
          if (run.over || lastActivity !== this.#lastActivity || !this.#idle()) {
            return;
          }
        }
        await this.#stop();
        return;
      }
      // A hold that outlasts the timeout must survive a restart, which ends
      // the hold before the app can take it again.
      if (this.#holds > 0) {
        this.#lastActivity = Date.now();
      }
      await this.#saveActivity();
      await this.heartbeat();
    } catch (error) {
      await this.fail(run, error);
      console.error('[void/sandbox] lifecycle check failed', error);
    } finally {
      if (this.container.running || this.run.starting || this.#stopping) {
        await this.armAlarm();
      }
    }
  }

  async invoke(operation: string, args: Array<unknown>): Promise<unknown> {
    if (!Array.isArray(args)) {
      throw new TypeError('Sandbox arguments must be an array.');
    }
    if (operation === 'destroy') {
      // Destroying a sandbox discards its files, including the idle snapshot.
      await this.#stop({ discardFiles: true });
      return;
    }
    if (operation === 'running') {
      return this.container.running;
    }
    const release = this.#hold();
    try {
      const result = await this.#operate(operation, args);
      if (result instanceof Response && result.body) {
        return untilBodyEnds(result as Response & { body: ReadableStream }, release);
      }
      release();
      return result;
    } catch (error) {
      release();
      throw error;
    }
  }

  async #operate(operation: string, args: Array<unknown>): Promise<unknown> {
    if (operation === 'snapshot') {
      const options = validateSandboxSnapshotOptions(args[0]);
      await this.ensureRunning();
      return this.takeSnapshot(options);
    }
    if (operation === 'files') {
      const [method, ...parameters] = args;
      if (!FILE_OPERATIONS.has(method as keyof Files)) {
        throw new TypeError(`Unsupported Sandbox file operation: ${String(method)}`);
      }
      await this.ensureRunning();
      const index = method === 'writeFile' || method === 'rename' ? 2 : 1;
      const { options, finish } = operationOptions(parameters[index]);
      parameters[index] = options;
      try {
        const files = new Files({ exec: (argv, options) => this.execProcess(argv, options) });
        const target = files[method as keyof Files] as (
          ...args: Array<unknown>
        ) => Promise<unknown>;
        const result = await target.apply(files, parameters);
        if (result instanceof Response && result.body) {
          return untilBodyEnds(result as Response & { body: ReadableStream }, finish);
        }
        finish();
        return result;
      } catch (error) {
        finish();
        throw error;
      }
    }
    if (operation === 'exec') {
      const [argv, value] = args;
      if (
        !Array.isArray(argv) ||
        argv.length === 0 ||
        (argv as Array<unknown>).some((arg) => typeof arg !== 'string')
      ) {
        throw new TypeError(
          'Sandbox exec requires an executable and arguments as an array of strings.',
        );
      }
      const { options, finish } = operationOptions(value);
      try {
        const run = await this.ensureRunning();
        const process = await this.execProcess(argv as Array<string>, {
          cwd: '/workspace',
          ...options,
        });
        void process.exitCode.then(finish, finish);
        // A process that outlives its run reports why the run ended.
        const exit: SandboxProcessExit = {};
        const record = () => {
          exit.failure = run.failure;
        };
        void process.exitCode.then(record, record);
        const stdout = process.stdout ?? null;
        const stderr = process.stderr ?? null;
        return {
          capability: new ProcessCapability(process, (released) =>
            this.#waitForExit(process.exitCode, exit, released),
          ),
          pid: process.pid,
          isPty: process.isPty ?? false,
          stdin: process.stdin ? this.#holdWrites(process.stdin) : null,
          stdout: stdout && OUTPUT_IS_ACTIVITY ? this.#countReads(stdout) : stdout,
          stderr: stderr && OUTPUT_IS_ACTIVITY ? this.#countReads(stderr) : stderr,
        } satisfies SandboxProcessWire;
      } catch (error) {
        finish();
        throw error;
      }
    }
    if (operation === 'fetch') {
      const [port, request] = args;
      if (!Number.isInteger(port) || (port as number) < 1 || (port as number) > 65_535) {
        throw new TypeError('Invalid Sandbox TCP port.');
      }
      await this.ensureRunning();
      return this.container.getTcpPort(port as number).fetch(request as Request);
    }
    throw new TypeError(`Unsupported Sandbox operation: ${operation}`);
  }

  /**
   * Waiting holds the sandbox until the process exits or the app drops the
   * process, for example when its request ends.
   */
  async #waitForExit(
    exitCode: Promise<number>,
    exit: SandboxProcessExit,
    released: AbortSignal,
  ): Promise<number> {
    const release = this.#hold();
    if (released.aborted) {
      release();
    }
    released.addEventListener('abort', release, { once: true });
    try {
      let code: number;
      try {
        code = await exitCode;
      } catch (error) {
        throw exit.failure ?? error;
      }
      if (exit.failure) {
        throw exit.failure;
      }
      return code;
    } finally {
      released.removeEventListener('abort', release);
      release();
    }
  }
}
