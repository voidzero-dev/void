import { RpcTarget, WorkerEntrypoint } from 'cloudflare:workers';
import {
  INVALID_SANDBOX_ID_MESSAGE,
  INVALID_SANDBOX_SNAPSHOT_MESSAGE,
  isSandboxId,
  isSandboxSnapshotId,
  SANDBOX_HEARTBEAT_MS,
  SANDBOX_ID_HEADER,
  SandboxContainer,
  validateSandboxOptions,
} from 'void/_sandbox-container';
import type {
  SandboxOptions,
  SandboxInstance,
  SandboxSnapshot,
  SandboxSnapshotOptions,
} from 'void/_sandbox-container';
import type { SandboxControlResult as Admission } from './sandbox-concurrency-counter.ts';
import { downloadSandboxHelper } from './sandbox-helper.ts';
import type { SandboxSnapshotReservation } from './sandbox-snapshots.ts';
type Control = {
  /** `internet` is whether the run's container has internet access. */
  reserve(instanceId: string, generation: string, internet: boolean): Promise<Admission>;
  /** `reused` says `reserve` was admitted within the reuse window. */
  started(
    instanceId: string,
    generation: string,
    reused: boolean,
    internet: boolean,
  ): Promise<Admission>;
  heartbeat(instanceId: string, generation: string, internet: boolean): Promise<Admission>;
  stopped(instanceId: string, generation: string): Promise<void>;
  sandboxHelper(): Promise<Uint8Array<ArrayBuffer>>;
  /** Checks the project's snapshot quota and reserves a record. */
  reserveSnapshot(image: string): Promise<SandboxSnapshotReservation>;
  /**
   * Records a taken snapshot, or drops the reservation when `snapshot` is
   * null. A repeated commit returns the first one's outcome.
   */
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
 * The controller's admission record for one run. `internet` is the internet
 * access the platform admitted the run with. `admittedAt` is the last
 * successful admission check.
 */
type Lease = {
  generation: string;
  phase: 'pending' | 'running' | 'stopped';
  internet: boolean;
  admittedAt?: number;
};
const LEASE_KEY = '__voidSandboxLease';
const CONTROL_TIMEOUT_MS = 5000;
// The platform may download the helper on a cold cache, which it bounds at
// 30 seconds. Waiting longer than that keeps the controller from starting a
// second download alongside it.
const HELPER_TIMEOUT_MS = 35_000;
// Operations reuse an admission this recent instead of checking again.
const ADMISSION_REUSE_MS = SANDBOX_HEARTBEAT_MS / 2;
// A heartbeat that fails without an answer (a timeout or transport error) is
// tolerated until this long after the last admission, about two heartbeats.
// An explicit denial always stops the sandbox at once.
const ADMISSION_GRACE_MS = SANDBOX_HEARTBEAT_MS * 2;
// The helper binary, fetched once per isolate.
let helperBytes: Uint8Array<ArrayBuffer> | undefined;

const DENIALS = new Set([
  'concurrency',
  'runtime_budget',
  'snapshots',
  'snapshot_unavailable',
  'internet_disabled',
]);
function denied(reason: string): Error {
  return new Error(`VOID_SANDBOX_${DENIALS.has(reason) ? reason : 'unavailable'}`);
}
async function bounded<T>(operation: Promise<T>, ms = CONTROL_TIMEOUT_MS): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(denied('unavailable')), ms);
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
  // resolves within this project's controller namespace, and the Durable Object checks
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

/**
 * The default entrypoint. Deployments from before the named `SandboxService`
 * bind it over RPC, so it keeps `getSandbox` and `deleteSnapshot` for them
 * after an upgrade or a rollback. Its `fetch` is the controller's public
 * surface, such as a workers.dev URL, so it never forwards to a sandbox.
 */
export default class SandboxDefaultEntrypoint extends SandboxService {
  override async fetch(): Promise<Response> {
    return new Response('Not found', { status: 404 });
  }
}

/**
 * What only a platform needs on top of the shared lifecycle in
 * `SandboxContainer`; no application code is loaded in this Worker.
 *
 * - **Admitted**: one policy (`#admit`) for startup, operations and the
 *   alarm's heartbeat, checked against the account's plan and budget.
 * - **Leased**: one record per run (`#saveLease`), so the platform's
 *   concurrency count is released exactly once, even after a restart.
 * - **Snapshots** belong to the project: the platform checks the quota,
 *   records each one and allows only the project's own restores.
 */
export class SandboxController extends SandboxContainer<ControllerEnv> {
  #finishing: Promise<void> | undefined;
  // The pending run's admitted internet access. `configure()` can change the
  // options while admission waits on the platform, so the container starts
  // with what was admitted.
  #internet: boolean | undefined;

  async #lease(): Promise<Lease | undefined> {
    return this.ctx.storage.get<Lease>(LEASE_KEY);
  }
  async #saveLease(lease: Lease): Promise<void> {
    await this.ctx.storage.put(LEASE_KEY, {
      generation: lease.generation,
      phase: lease.phase,
      internet: lease.internet,
      admittedAt: lease.admittedAt,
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
              lease.internet,
            )
          : this.env.__VOID_SANDBOX_CONTROL[method](
              this.ctx.id.toString(),
              lease.generation,
              lease.internet,
            ),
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

  protected override get image(): string {
    return this.env.__VOID_SANDBOX_IMAGE === 'cloudflare/debian-trixie'
      ? 'cloudflare/debian-trixie'
      : this.container.images.default;
  }
  protected override get entrypoint(): Array<string> | undefined {
    return this.image === 'cloudflare/debian-trixie' ? ['sleep', 'infinity'] : undefined;
  }
  protected override instanceType: SandboxInstance = 'lite';
  protected override get enableInternet(): boolean {
    return this.#internet ?? super.enableInternet;
  }

  protected override async beforeStart(): Promise<void> {
    this.instanceType = this.env.__VOID_SANDBOX_INSTANCE ?? 'lite';
    let lease = await this.#lease();
    if (lease?.phase === 'running' && this.container.running) {
      await this.#saveLease(await this.#admit('heartbeat', lease));
      await this.armAlarm();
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
    lease = { generation: crypto.randomUUID(), phase: 'pending', internet: super.enableInternet };
    this.#internet = lease.internet;
    await this.#saveLease(lease);
    // A start that dies before it finishes still releases its reservation.
    await this.armAlarm();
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
    // A commit can time out after the platform recorded it. A repeated commit
    // returns the first one's outcome, so retry once rather than lose a
    // snapshot that exists and counts toward the project's limits.
    const commit = () => bounded(control.commitSnapshot(reserved.reservation, snapshot));
    const committed = await commit().catch(commit);
    if (!committed.ok) {
      throw denied(committed.reason);
    }
    return snapshot;
  }
  protected override async allowSnapshot(id: string): Promise<boolean> {
    const result = await bounded(
      this.env.__VOID_SANDBOX_CONTROL.authorizeSnapshot(id, this.#snapshotImage),
    );
    return result.ok;
  }
  /**
   * The platform keeps one verified copy of the helper. An older platform
   * after a rollback has no copy to give, so then the controller downloads
   * and verifies the helper itself.
   */
  async #helper(): Promise<Uint8Array<ArrayBuffer>> {
    try {
      return await bounded(this.env.__VOID_SANDBOX_CONTROL.sandboxHelper(), HELPER_TIMEOUT_MS);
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
      await this.#saveLease({ ...(await this.#admit('started', lease)), phase: 'running' });
    }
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
      await this.fail(error);
      throw error;
    }
  }
  protected override async heartbeat(): Promise<void> {
    const lease = await this.#lease();
    // A running container without an admitted run is never kept.
    if (lease?.phase !== 'running') {
      throw denied('unavailable');
    }
    await this.#saveLease(await this.#admit('heartbeat', lease));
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
      // Retried by the alarm until the platform confirms the release.
      await this.armAlarm();
      await bounded(
        this.env.__VOID_SANDBOX_CONTROL.stopped(this.ctx.id.toString(), lease.generation),
      );
      await this.ctx.storage.delete(LEASE_KEY);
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
}
