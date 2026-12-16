import { RpcTarget, WorkerEntrypoint } from 'cloudflare:workers';
import {
  INVALID_SANDBOX_ID_MESSAGE,
  INVALID_SANDBOX_SNAPSHOT_MESSAGE,
  isSandboxId,
  isSandboxSnapshotId,
  SANDBOX_ID_HEADER,
  SandboxContainer,
  validateSandboxOptions,
} from 'void/_sandbox-container';
import type {
  SandboxOptions,
  SandboxInstance,
  SandboxProcessWire,
  SandboxSnapshot,
  SandboxSnapshotOptions,
} from 'void/_sandbox-container';
import { downloadSandboxHelper } from './sandbox-helper.ts';

type Admission = { ok: true } | { ok: false; reason: string };
type Control = {
  reserve(instanceId: string, generation: string): Promise<Admission>;
  /** `reused` says `reserve` was admitted within the reuse window. */
  started(instanceId: string, generation: string, reused?: boolean): Promise<Admission>;
  heartbeat(instanceId: string, generation: string): Promise<Admission>;
  stopped(instanceId: string, generation: string): Promise<void>;
  sandboxHelper(): Promise<Uint8Array<ArrayBuffer>>;
  /** Checks the project's snapshot quota and reserves a record. */
  reserveSnapshot(
    image: string,
  ): Promise<{ ok: true; reservation: string } | { ok: false; reason: string }>;
  /** Records a taken snapshot, or drops the reservation when `snapshot` is null. */
  commitSnapshot(reservation: string, snapshot: SandboxSnapshot | null): Promise<Admission>;
  /** Allows a restore only of this project's snapshot of the same image. */
  authorizeSnapshot(id: string, image: string): Promise<Admission>;
  deleteSnapshot(id: string): Promise<Admission>;
};
type ControllerEnv = {
  SANDBOX: DurableObjectNamespace<SandboxController>;
  __VOID_SANDBOX_CONTROL: Control;
  __VOID_SANDBOX_IMAGE?: string;
  __VOID_SANDBOX_INSTANCE?: SandboxInstance;
};
/**
 * The controller's only durable lifecycle record. `admittedAt` is the last
 * successful admission check; `lastActivity` is when the sandbox was last in
 * use, as of the last lease write.
 */
type Lease = {
  generation: string;
  phase: 'pending' | 'running' | 'stopped';
  admittedAt?: number;
  lastActivity?: number;
};
const LEASE_KEY = '__voidSandboxLease';
// The snapshot `snapshotOnIdle` took before the last idle stop.
const IDLE_SNAPSHOT_KEY = '__voidSandboxIdleSnapshot';
const HEARTBEAT_MS = 30_000;
const CONTROL_TIMEOUT_MS = 5000;
// Operations reuse an admission this recent instead of checking again.
const ADMISSION_REUSE_MS = HEARTBEAT_MS / 2;
// A heartbeat that fails without an answer (a timeout or transport error) is
// tolerated until this long after the last admission, about two heartbeats.
// An explicit denial always stops the sandbox at once.
const ADMISSION_GRACE_MS = HEARTBEAT_MS * 2;
// Bytes a relayed WebSocket peer may fall behind, beyond the message just sent.
const RELAY_BACKLOG_BYTES = 16 * 1024 * 1024;
// The helper binary, fetched once per isolate.
let helperBytes: Uint8Array<ArrayBuffer> | undefined;

const DENIALS = new Set(['concurrency', 'runtime_budget', 'snapshots', 'snapshot_unavailable']);
function denied(reason: string): Error {
  return new Error(`VOID_SANDBOX_${DENIALS.has(reason) ? reason : 'unavailable'}`);
}
async function bounded<T>(operation: Promise<T>): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(denied('unavailable')), CONTROL_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
}

class SandboxCapability extends RpcTarget {
  #sandbox: DurableObjectStub<SandboxController>;
  constructor(sandbox: DurableObjectStub<SandboxController>) {
    super();
    this.#sandbox = sandbox;
  }
  // oxlint-disable-next-line quality/no-unknown-returns -- This RPC forwards the operation-specific result to the SDK for decoding.
  async invoke(operation: string, args: Array<unknown>): Promise<unknown> {
    // No raw stub, control binding, configuration, alarm or startup authority.
    if (!['exec', 'files', 'fetch', 'running', 'destroy', 'snapshot'].includes(operation)) {
      throw new TypeError(`Unsupported Sandbox operation: ${operation}`);
    }
    return this.#sandbox.invoke(operation, args);
  }
}

/**
 * The app's `__VOID_SANDBOX` binding targets this named entrypoint. It is not the
 * default export, so the Worker's own public `fetch` can never forward to a sandbox.
 */
export class SandboxService extends WorkerEntrypoint<ControllerEnv> {
  async getSandbox(id: string, options: SandboxOptions = {}): Promise<SandboxCapability> {
    if (!isSandboxId(id)) {
      throw new TypeError(INVALID_SANDBOX_ID_MESSAGE);
    }
    validateSandboxOptions(options);
    const stub = this.env.SANDBOX.getByName(id);
    await stub.configure(options);
    return new SandboxCapability(stub);
  }
  async deleteSnapshot(id: string): Promise<void> {
    if (!isSandboxSnapshotId(id)) {
      throw new TypeError(INVALID_SANDBOX_SNAPSHOT_MESSAGE);
    }
    const result = await bounded(this.env.__VOID_SANDBOX_CONTROL.deleteSnapshot(id));
    if (!result.ok) {
      throw denied(result.reason);
    }
  }
  // WebSocket upgrades cannot travel over RPC. The app names a sandbox, which
  // resolves within this deployment's namespace, and the Durable Object checks
  // the port.
  async fetch(request: Request): Promise<Response> {
    const id = request.headers.get(SANDBOX_ID_HEADER);
    if (!isSandboxId(id)) {
      return new Response(INVALID_SANDBOX_ID_MESSAGE, { status: 400 });
    }
    const headers = new Headers(request.headers);
    headers.delete(SANDBOX_ID_HEADER);
    return this.env.SANDBOX.getByName(id).fetch(new Request(request, { headers }));
  }
}

/** The controller's public surface, such as a workers.dev URL, reaches only this. */
export default {
  fetch(): Response {
    return new Response('Not found', { status: 404 });
  },
} satisfies ExportedHandler;

type LaunchFailure = { failure?: Error };

/**
 * Platform-owned lifecycle; no application code is loaded in this Worker.
 *
 * - **In use**: every operation, process wait, response body, stdin write and
 *   WebSocket takes a hold (`#hold`) and releases it on every exit path,
 *   including the app dropping it. Process output does not count.
 * - **Idle**: no hold is open and `inactivityTimeoutMs` has passed since the
 *   last one began or ended (`#idle`). The alarm stops idle sandboxes.
 * - **Admitted**: one policy (`#admit`) for startup and heartbeats.
 * - **Persisted**: one record, the lease (`#saveLease`), written at startup,
 *   on admission and by the alarm. Holds never wait on storage.
 */
export class SandboxController extends SandboxContainer<ControllerEnv> {
  #finishing: Promise<void> | undefined;
  #holds = 0;
  #lastActivity: number | undefined;
  #generation: LaunchFailure = {};
  protected override processContext(exitCode: Promise<number>): LaunchFailure {
    const generation = this.#generation;
    const completion: LaunchFailure = {};
    const capture = () => {
      completion.failure = generation.failure;
    };
    void exitCode.then(capture, capture);
    return completion;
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
  #idle(): boolean {
    // Unknown activity, such as a lease from an older write, is not idle.
    const lastActivity = this.#lastActivity ?? Date.now();
    return this.#holds === 0 && Date.now() >= lastActivity + this.inactivityTimeoutMs;
  }
  async #lease(): Promise<Lease | undefined> {
    const lease = await this.ctx.storage.get<Lease>(LEASE_KEY);
    // After a restart the stored time is the best record of use. It trails
    // the lost one by at most one alarm, and a restart has already ended
    // every hold.
    this.#lastActivity ??= lease?.lastActivity;
    return lease;
  }
  async #saveLease(lease: Lease): Promise<void> {
    await this.ctx.storage.put(LEASE_KEY, {
      ...lease,
      lastActivity: this.#lastActivity,
    } satisfies Lease);
  }
  /**
   * Startup (`reserve`, `started`) must be admitted. A heartbeat's explicit
   * denial rejects at once; a heartbeat with no answer (a timeout or transport
   * error) is tolerated until `ADMISSION_GRACE_MS` after the last admission.
   * Resolves with the lease to keep. A rejection stops the sandbox.
   */
  async #admit(method: 'reserve' | 'started' | 'heartbeat', lease: Lease): Promise<Lease> {
    // A start right after its reservation reuses that admission, so a cold
    // start runs the full check once.
    const reused =
      method === 'started' && Date.now() - (lease.admittedAt ?? 0) < ADMISSION_REUSE_MS;
    let result: Admission;
    try {
      result = await bounded(
        method === 'started'
          ? this.env.__VOID_SANDBOX_CONTROL.started(
              this.ctx.id.toString(),
              lease.generation,
              reused,
            )
          : this.env.__VOID_SANDBOX_CONTROL[method](this.ctx.id.toString(), lease.generation),
      );
    } catch (error) {
      if (method === 'heartbeat' && Date.now() - (lease.admittedAt ?? 0) < ADMISSION_GRACE_MS) {
        console.warn('[void/sandbox] admission heartbeat failed; retrying', error);
        return lease;
      }
      throw error;
    }
    if (!result.ok) {
      throw denied(result.reason);
    }
    return reused ? lease : { ...lease, admittedAt: Date.now() };
  }

  protected override async waitForProcessExit(
    exitCode: Promise<number>,
    context: unknown,
    released: AbortSignal,
  ): Promise<number> {
    // Waiting holds the sandbox until the process exits or the app drops the
    // process, for example when its request ends.
    const release = this.#hold();
    if (released.aborted) {
      release();
    }
    released.addEventListener('abort', release, { once: true });
    try {
      try {
        const code = await exitCode;
        if ((context as { failure?: Error })?.failure) {
          throw (context as { failure: Error }).failure;
        }
        return code;
      } catch (error) {
        throw (context as { failure?: Error })?.failure ?? error;
      }
    } finally {
      released.removeEventListener('abort', release);
      release();
    }
  }
  /** Holds until the body is read to the end, fails or is cancelled. */
  #holdBody(response: Response & { body: ReadableStream }, release: () => void): Response {
    const reader = response.body.getReader();
    return new Response(
      new ReadableStream(
        {
          pull: async (controller) => {
            try {
              const chunk = await reader.read();
              if (chunk.done) {
                release();
                controller.close();
              } else {
                controller.enqueue(chunk.value);
              }
            } catch (error) {
              release();
              controller.error(error);
            }
          },
          cancel: async (reason) => {
            release();
            await reader.cancel(reason);
          },
        },
        { highWaterMark: 0 },
      ),
      response,
    );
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
  /**
   * Relays an accepted socket, holding the sandbox until either side ends.
   * Workers can't pause an accepted socket, so a peer that reads more slowly
   * than the other side sends is disconnected once it falls
   * `RELAY_BACKLOG_BYTES` behind, instead of buffering in this isolate.
   */
  #relay(upstream: WebSocket, release: () => void): WebSocket {
    const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
    let open = true;
    const end = (peer: WebSocket, code: number, reason: string) => {
      if (!open) {
        return;
      }
      open = false;
      // 1005, 1006 and 1015 describe a close and cannot be sent in one.
      if (code === 1005 || code === 1006 || code === 1015) {
        peer.close();
      } else {
        peer.close(code, reason);
      }
      release();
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
        const size = typeof data === 'string' ? data.length * 3 : data.byteLength;
        if (to.bufferedAmount - size > RELAY_BACKLOG_BYTES) {
          from.close(1013, 'Sandbox WebSocket peer is too slow.');
          end(to, 1013, 'Sandbox WebSocket peer is too slow.');
        }
      });
      from.addEventListener('close', (event) => end(to, event.code, event.reason));
      from.addEventListener('error', () => end(to, 1011, 'Sandbox WebSocket failed.'));
    }
    return client;
  }
  override async fetch(request: Request): Promise<Response> {
    const release = this.#hold();
    let response: Response;
    try {
      response = await super.fetch(request);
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
    return this.#holdBody(response as Response & { body: ReadableStream }, release);
  }
  // oxlint-disable-next-line quality/no-unknown-returns -- Preserve the inherited RPC result contract while wrapping streams.
  override async invoke(operation: string, args: Array<unknown>): Promise<unknown> {
    if (!['exec', 'files', 'fetch', 'snapshot'].includes(operation)) {
      return super.invoke(operation, args);
    }
    const release = this.#hold();
    try {
      const result = await super.invoke(operation, args);
      if (result instanceof Response && result.body) {
        return this.#holdBody(result as Response & { body: ReadableStream }, release);
      }
      if (operation === 'exec') {
        const process = result as SandboxProcessWire;
        if (process.stdin) {
          process.stdin = this.#holdWrites(process.stdin);
        }
      }
      release();
      return result;
    } catch (error) {
      release();
      throw error;
    }
  }
  protected override get image(): string {
    return this.env.__VOID_SANDBOX_IMAGE === 'cloudflare/debian-trixie'
      ? 'cloudflare/debian-trixie'
      : this.container.images.default;
  }
  protected override get entrypoint(): Array<string> | undefined {
    return this.image === 'cloudflare/debian-trixie' ? ['sleep', 'infinity'] : undefined;
  }
  protected override instanceType: SandboxInstance = 'lite';

  async #arm(): Promise<void> {
    await this.ctx.storage.setAlarm(Date.now() + HEARTBEAT_MS);
  }
  protected override async beforeStart(): Promise<void> {
    this.instanceType = this.env.__VOID_SANDBOX_INSTANCE ?? 'lite';
    let lease = await this.#lease();
    if (lease?.phase === 'running' && this.container.running) {
      await this.#saveLease(await this.#admit('heartbeat', lease));
      await this.#arm();
      return;
    }
    if (lease) {
      if (this.container.running) {
        await this.container.destroy();
      }
      await this.stopped();
    }
    // A container with no durable admission record must never be adopted.
    if (this.container.running) {
      await this.container.destroy();
    }
    this.#generation = {};
    lease = { generation: crypto.randomUUID(), phase: 'pending' };
    await this.#saveLease(lease);
    await this.#arm();
    await this.#saveLease(await this.#admit('reserve', lease));
  }
  protected override async initialize(): Promise<void> {
    await super.initialize();
    if (this.env.__VOID_SANDBOX_IMAGE === 'cloudflare/debian-trixie') {
      helperBytes ??= await this.#helper();
      const result = await this.initializationOutput(
        [
          'node',
          '-e',
          'const fs=require("node:fs");const chunks=[];process.stdin.on("data",c=>chunks.push(c));process.stdin.on("end",()=>{const path="/usr/local/bin/sandbox-shim-"+require("node:crypto").randomUUID();fs.writeFileSync(path,Buffer.concat(chunks),{mode:0o755});fs.renameSync(path,"/usr/local/bin/sandbox-shim");});',
        ],
        { stdin: new Blob([helperBytes]).stream() },
        30_000,
      );
      if (result.exitCode !== 0) {
        throw denied('unavailable');
      }
    }
  }
  get #snapshotImage(): string {
    return this.env.__VOID_SANDBOX_IMAGE ?? this.image;
  }
  /** Snapshots belong to the project: the platform checks the quota and records each one. */
  protected override async takeSnapshot(options: SandboxSnapshotOptions): Promise<SandboxSnapshot> {
    const control = this.env.__VOID_SANDBOX_CONTROL;
    const reserved = await bounded(control.reserveSnapshot(this.#snapshotImage));
    if (!reserved.ok) {
      throw denied(reserved.reason);
    }
    let snapshot: SandboxSnapshot;
    try {
      snapshot = await super.takeSnapshot(options);
    } catch (error) {
      await bounded(control.commitSnapshot(reserved.reservation, null)).catch(() => {});
      throw error;
    }
    const committed = await bounded(control.commitSnapshot(reserved.reservation, snapshot));
    if (!committed.ok) {
      throw denied(committed.reason);
    }
    return snapshot;
  }
  /**
   * Restores only a snapshot the platform allows. An explicit one that isn't
   * allowed fails the start; an idle snapshot that isn't starts from the image.
   */
  protected override async startSnapshot(): Promise<string | undefined> {
    const explicit = await super.startSnapshot();
    const id =
      explicit ??
      (this.snapshotOnIdle ? await this.ctx.storage.get<string>(IDLE_SNAPSHOT_KEY) : undefined);
    if (!id) {
      return undefined;
    }
    const result = await bounded(
      this.env.__VOID_SANDBOX_CONTROL.authorizeSnapshot(id, this.#snapshotImage),
    );
    if (result.ok) {
      return id;
    }
    if (explicit) {
      throw denied('snapshot_unavailable');
    }
    await this.ctx.storage.delete(IDLE_SNAPSHOT_KEY);
    return undefined;
  }
  /** Keeps one idle snapshot per sandbox. A failed snapshot keeps the previous one. */
  async #snapshotBeforeIdleStop(): Promise<void> {
    try {
      const snapshot = await this.takeSnapshot({ name: 'void-idle' });
      const previous = await this.ctx.storage.get<string>(IDLE_SNAPSHOT_KEY);
      await this.ctx.storage.put(IDLE_SNAPSHOT_KEY, snapshot.id);
      if (previous && previous !== snapshot.id) {
        await bounded(this.env.__VOID_SANDBOX_CONTROL.deleteSnapshot(previous)).catch(
          (error: unknown) => console.warn('[void/sandbox] previous idle snapshot remains', error),
        );
      }
    } catch (error) {
      console.warn('[void/sandbox] idle snapshot failed; stopping without one', error);
    }
  }
  /**
   * The platform keeps one verified copy of the helper. An older platform
   * after a rollback has no copy to give, so then the controller downloads
   * and verifies the helper itself.
   */
  async #helper(): Promise<Uint8Array<ArrayBuffer>> {
    try {
      return await bounded(this.env.__VOID_SANDBOX_CONTROL.sandboxHelper());
    } catch (error) {
      console.warn('[void/sandbox] platform helper unavailable; downloading it', error);
      return downloadSandboxHelper();
    }
  }
  protected override async afterStart(): Promise<void> {
    const lease = await this.#lease();
    if (!lease || lease.phase === 'stopped' || !this.container.running) {
      throw denied('unavailable');
    }
    if (lease.phase === 'pending') {
      const admitted = await this.#admit('started', lease);
      this.#lastActivity = Date.now();
      await this.#saveLease({ ...admitted, phase: 'running' });
    }
    await this.#arm();
  }
  protected override async beforeUse(): Promise<void> {
    const lease = await this.#lease();
    if (!lease || lease.phase !== 'running') {
      throw denied('unavailable');
    }
    if (Date.now() - (lease.admittedAt ?? 0) < ADMISSION_REUSE_MS) {
      return;
    }
    try {
      const admitted = await this.#admit('heartbeat', lease);
      if (admitted !== lease) {
        await this.#saveLease(admitted);
      }
    } catch (error) {
      this.#generation.failure = error instanceof Error ? error : denied('unavailable');
      await this.destroy().catch(() => {});
      throw error;
    }
  }
  protected override async stopped(): Promise<void> {
    if (this.#finishing) {
      return this.#finishing;
    }
    const pending = (async () => {
      if (this.container.running) {
        return;
      }
      const lease = await this.#lease();
      if (!lease) {
        return;
      }
      await this.#saveLease({ ...lease, phase: 'stopped' });
      await this.#arm();
      await bounded(
        this.env.__VOID_SANDBOX_CONTROL.stopped(this.ctx.id.toString(), lease.generation),
      );
      await this.ctx.storage.delete(LEASE_KEY);
      this.#lastActivity = undefined;
      await this.ctx.storage.deleteAlarm();
    })();
    this.#finishing = pending;
    try {
      await pending;
    } finally {
      if (this.#finishing === pending) {
        this.#finishing = undefined;
      }
    }
  }
  async alarm(): Promise<void> {
    try {
      const lease = await this.#lease();
      if (!lease) {
        return;
      }
      if (lease.phase === 'running' && this.container.running) {
        if (this.#idle()) {
          if (this.snapshotOnIdle) {
            await this.#snapshotBeforeIdleStop();
            // Use during the snapshot cancels the stop; the snapshot stays.
            if (!this.#idle()) {
              return;
            }
          }
          await this.destroy();
          return;
        }
        await this.#saveLease(await this.#admit('heartbeat', lease));
      } else if (lease.phase !== 'pending' || !this.starting) {
        await this.destroy();
      }
    } catch (error) {
      this.#generation.failure = error instanceof Error ? error : denied('unavailable');
      await this.destroy().catch(() => {});
      console.error('[void/sandbox] lifecycle check failed', error);
    } finally {
      if (await this.ctx.storage.get(LEASE_KEY)) {
        await this.#arm();
      }
    }
  }
}
