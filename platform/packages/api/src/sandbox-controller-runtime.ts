import { RpcTarget, WorkerEntrypoint } from 'cloudflare:workers';
import {
  INVALID_SANDBOX_ID_MESSAGE,
  isSandboxId,
  SANDBOX_ID_HEADER,
  SandboxContainer,
  validateSandboxOptions,
} from 'void/_sandbox-container';
import type { SandboxOptions, SandboxInstance } from 'void/_sandbox-container';
import { getSandboxShim } from './sandbox-shim.ts';

type Admission = { ok: true } | { ok: false; reason: string };
type Control = {
  reserve(instanceId: string, generation: string): Promise<Admission>;
  started(instanceId: string, generation: string): Promise<Admission>;
  heartbeat(instanceId: string, generation: string): Promise<Admission>;
  stopped(instanceId: string, generation: string): Promise<void>;
};
type ControllerEnv = {
  SANDBOX: DurableObjectNamespace<SandboxController>;
  __VOID_SANDBOX_CONTROL: Control;
  __VOID_SANDBOX_IMAGE?: string;
  __VOID_SANDBOX_INSTANCE?: SandboxInstance;
};
/** `admittedAt` is the time of the last successful admission check. */
type Lease = { generation: string; phase: 'pending' | 'running' | 'stopped'; admittedAt?: number };
const LEASE_KEY = '__voidSandboxLease';
const ACTIVITY_KEY = '__voidSandboxActivity';
type Activity = { lastActivity: number; idleDeadline: number };
const HEARTBEAT_MS = 30_000;
const CONTROL_TIMEOUT_MS = 5000;
// Operations reuse an admission this recent instead of checking again.
const ADMISSION_REUSE_MS = HEARTBEAT_MS / 2;
// A heartbeat that fails without an answer (a timeout or transport error) is
// tolerated until this long after the last admission, about two heartbeats.
// An explicit denial always stops the sandbox at once.
const ADMISSION_GRACE_MS = HEARTBEAT_MS * 2;

function denied(reason: string): Error {
  return new Error(
    `VOID_SANDBOX_${reason === 'concurrency' || reason === 'runtime_budget' ? reason : 'unavailable'}`,
  );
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
    if (!['exec', 'files', 'fetch', 'running', 'destroy'].includes(operation)) {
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

/** Platform-owned lifecycle; no application code is loaded in this Worker. */
export class SandboxController extends SandboxContainer<ControllerEnv> {
  #finishing: Promise<void> | undefined;
  #activity: Activity | undefined;
  #activityReady: Promise<void> | undefined;
  #activityDirty = false;
  #busy = 0;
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

  async #loadActivity(): Promise<void> {
    // Concurrent callers share one read; a failed read is retried by the next.
    this.#activityReady ??= this.ctx.storage.get<Activity>(ACTIVITY_KEY).then(
      (activity) => {
        // Activity recorded while the read was pending is newer.
        this.#activity ??= activity;
      },
      (error: unknown) => {
        this.#activityReady = undefined;
        throw error;
      },
    );
    await this.#activityReady;
  }
  /**
   * Records activity in memory, so streams never wait on storage. The alarm,
   * startup and the end of each operation persist it. If the Durable Object is
   * evicted, the stored time can trail the lost one by up to one heartbeat, so
   * the idle stop can come that much early. Eviction has already ended every
   * operation and socket, so no live work is cut short.
   */
  #mark(): void {
    if (!this.container.running) {
      return;
    }
    const lastActivity = Date.now();
    this.#activity = { lastActivity, idleDeadline: lastActivity + this.inactivityTimeoutMs };
    this.#activityDirty = true;
  }
  async #flush(): Promise<void> {
    if (!this.#activityDirty || !this.#activity) {
      return;
    }
    this.#activityDirty = false;
    try {
      await this.ctx.storage.put(ACTIVITY_KEY, this.#activity);
    } catch (error) {
      this.#activityDirty = true;
      throw error;
    }
  }
  #active(): () => Promise<void> {
    this.#busy++;
    this.#mark();
    let finished = false;
    return async () => {
      if (finished) {
        return;
      }
      finished = true;
      try {
        this.#mark();
        await this.#flush();
      } finally {
        this.#busy--;
      }
    };
  }
  override async configure(options: SandboxOptions): Promise<void> {
    await super.configure(options);
    await this.#loadActivity();
    if (this.#activity) {
      this.#activity = {
        ...this.#activity,
        idleDeadline: this.#activity.lastActivity + this.inactivityTimeoutMs,
      };
      this.#activityDirty = true;
      await this.#flush();
    }
  }
  protected override async waitForProcessExit(
    exitCode: Promise<number>,
    context?: unknown,
  ): Promise<number> {
    const finish = this.#active();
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
      await finish();
    }
  }
  #readable(stream: ReadableStream, finish?: () => Promise<void>): ReadableStream {
    const reader = stream.getReader();
    return new ReadableStream(
      {
        pull: async (controller) => {
          try {
            const chunk = await reader.read();
            if (chunk.done) {
              controller.close();
              await finish?.();
            } else {
              // Workers RPC eagerly pumps transferred streams, even if the
              // application never reads them. A pending transport read must
              // not keep an unattended background process alive forever.
              if (!finish) {
                this.#mark();
              }
              controller.enqueue(chunk.value);
            }
          } catch (error) {
            controller.error(error);
            await finish?.();
          }
        },
        cancel: async (reason) => {
          try {
            await reader.cancel(reason);
          } finally {
            if (finish) {
              await finish();
            }
          }
        },
      },
      { highWaterMark: 0 },
    );
  }
  #writable(stream: WritableStream): WritableStream {
    const writer = stream.getWriter();
    const run = async (operation: () => Promise<void>) => {
      const finish = this.#active();
      try {
        await operation();
      } finally {
        await finish();
      }
    };
    return new WritableStream({
      // A pending write keeps the sandbox busy; only the end is persisted.
      write: async (chunk) => {
        this.#busy++;
        this.#mark();
        try {
          await writer.write(chunk);
        } finally {
          this.#mark();
          this.#busy--;
        }
      },
      close: () => run(() => writer.close()),
      abort: (reason) => run(() => writer.abort(reason)),
    });
  }
  /** Relays an accepted socket so its lifetime counts as activity. */
  #relay(upstream: WebSocket, finish: () => Promise<void>): WebSocket {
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
      // Activity is best effort once the socket is gone; finish() always
      // releases the busy count.
      finish().catch((error: unknown) => {
        console.error('[void/sandbox] WebSocket activity update failed', error);
      });
    };
    for (const [from, to] of [
      [server, upstream],
      [upstream, server],
    ] as const) {
      from.accept();
      from.addEventListener('message', (event) => {
        if (open) {
          to.send(event.data as string | ArrayBuffer);
        }
      });
      from.addEventListener('close', (event) => end(to, event.code, event.reason));
      from.addEventListener('error', () => end(to, 1011, 'Sandbox WebSocket failed.'));
    }
    return client;
  }
  override async fetch(request: Request): Promise<Response> {
    const finish = this.#active();
    let response: Response;
    try {
      response = await super.fetch(request);
    } catch (error) {
      await finish();
      throw error;
    }
    if (response.webSocket) {
      return new Response(null, {
        status: 101,
        headers: response.headers,
        webSocket: this.#relay(response.webSocket, finish),
      });
    }
    if (!response.body) {
      await finish();
      return response;
    }
    return new Response(this.#readable(response.body, finish), response);
  }
  // oxlint-disable-next-line quality/no-unknown-returns -- Preserve the inherited RPC result contract while wrapping streams.
  override async invoke(operation: string, args: Array<unknown>): Promise<unknown> {
    if (!['exec', 'files', 'fetch'].includes(operation)) {
      return super.invoke(operation, args);
    }
    const finish = this.#active();
    let streaming = false;
    try {
      const result = await super.invoke(operation, args);
      if (result instanceof Response && result.body) {
        streaming = true;
        return new Response(this.#readable(result.body, finish), result);
      }
      if (operation === 'exec') {
        const process = result as {
          stdout: ReadableStream | null;
          stderr: ReadableStream | null;
          stdin: WritableStream | null;
        };
        if (process.stdout) {
          process.stdout = this.#readable(process.stdout);
        }
        if (process.stderr) {
          process.stderr = this.#readable(process.stderr);
        }
        if (process.stdin) {
          process.stdin = this.#writable(process.stdin);
        }
      }
      return result;
    } finally {
      if (!streaming) {
        await finish();
      }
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
  /**
   * Rejects on a denial, or on a failure once the grace period since the last
   * admission has passed. The caller then stops the sandbox.
   */
  async #heartbeat(lease: Lease): Promise<void> {
    let result: Admission;
    try {
      result = await bounded(
        this.env.__VOID_SANDBOX_CONTROL.heartbeat(this.ctx.id.toString(), lease.generation),
      );
    } catch (error) {
      if (Date.now() - (lease.admittedAt ?? 0) < ADMISSION_GRACE_MS) {
        console.warn('[void/sandbox] admission heartbeat failed; retrying', error);
        return;
      }
      throw error;
    }
    if (!result.ok) {
      throw denied(result.reason);
    }
    await this.ctx.storage.put(LEASE_KEY, { ...lease, admittedAt: Date.now() } satisfies Lease);
  }
  async #control(method: 'reserve' | 'started', lease: Lease): Promise<void> {
    const result = await bounded(
      this.env.__VOID_SANDBOX_CONTROL[method](this.ctx.id.toString(), lease.generation),
    );
    if (!result.ok) {
      throw denied(result.reason);
    }
  }
  protected override async beforeStart(): Promise<void> {
    this.instanceType = this.env.__VOID_SANDBOX_INSTANCE ?? 'lite';
    let lease = await this.ctx.storage.get<Lease>(LEASE_KEY);
    if (lease?.phase === 'running' && this.container.running) {
      await this.#heartbeat(lease);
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
    await this.ctx.storage.put(LEASE_KEY, lease);
    await this.#arm();
    await this.#control('reserve', lease);
  }
  protected override async initialize(): Promise<void> {
    await super.initialize();
    if (this.env.__VOID_SANDBOX_IMAGE === 'cloudflare/debian-trixie') {
      const bytes = await getSandboxShim();
      const result = await this.initializationOutput(
        [
          'node',
          '-e',
          'const fs=require("node:fs");const chunks=[];process.stdin.on("data",c=>chunks.push(c));process.stdin.on("end",()=>{const path="/usr/local/bin/sandbox-shim-"+require("node:crypto").randomUUID();fs.writeFileSync(path,Buffer.concat(chunks),{mode:0o755});fs.renameSync(path,"/usr/local/bin/sandbox-shim");});',
        ],
        { stdin: new Blob([bytes as Uint8Array<ArrayBuffer>]).stream() },
        30_000,
      );
      if (result.exitCode !== 0) {
        throw denied('unavailable');
      }
    }
  }
  protected override async afterStart(): Promise<void> {
    const lease = await this.ctx.storage.get<Lease>(LEASE_KEY);
    if (!lease || lease.phase === 'stopped' || !this.container.running) {
      throw denied('unavailable');
    }
    if (lease.phase === 'pending') {
      await this.#control('started', lease);
      await this.ctx.storage.put(LEASE_KEY, {
        ...lease,
        phase: 'running',
        admittedAt: Date.now(),
      } satisfies Lease);
      this.#mark();
      await this.#flush();
    }
    await this.#arm();
  }
  protected override async beforeUse(): Promise<void> {
    const lease = await this.ctx.storage.get<Lease>(LEASE_KEY);
    if (!lease || lease.phase !== 'running') {
      throw denied('unavailable');
    }
    if (Date.now() - (lease.admittedAt ?? 0) < ADMISSION_REUSE_MS) {
      return;
    }
    try {
      await this.#heartbeat(lease);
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
      const lease = await this.ctx.storage.get<Lease>(LEASE_KEY);
      if (!lease) {
        return;
      }
      await this.ctx.storage.put(LEASE_KEY, { ...lease, phase: 'stopped' } satisfies Lease);
      await this.#arm();
      await bounded(
        this.env.__VOID_SANDBOX_CONTROL.stopped(this.ctx.id.toString(), lease.generation),
      );
      await this.ctx.storage.delete(LEASE_KEY);
      await this.ctx.storage.delete(ACTIVITY_KEY);
      this.#activity = undefined;
      this.#activityDirty = false;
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
      const lease = await this.ctx.storage.get<Lease>(LEASE_KEY);
      if (!lease) {
        return;
      }
      if (lease.phase === 'running' && this.container.running) {
        await this.#loadActivity();
        if (!this.#activity) {
          this.#mark();
        }
        if (this.#busy === 0 && this.#activity && Date.now() >= this.#activity.idleDeadline) {
          await this.destroy();
          return;
        }
        await this.#flush();
        await this.#heartbeat(lease);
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
