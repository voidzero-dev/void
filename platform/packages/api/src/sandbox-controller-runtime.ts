import {
  DEFAULT_SANDBOX_INSTANCE_TYPE,
  DEFAULT_SANDBOX_MAX_INSTANCE_TYPE,
  SANDBOX_NODE_IMAGE,
  sandboxSizeLimitError,
} from '@void/deploy-core';
import { within } from '@void/deploy-core/async';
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
  SandboxImageReferences,
  SandboxOptions,
  SandboxInstanceType,
  SandboxSnapshot,
  SandboxSnapshotOptions,
} from 'void/_sandbox-container';
import type { SandboxControlResult as Admission } from './sandbox-concurrency-counter.ts';
import type { SandboxControl } from './sandbox-control.ts';
import { downloadSandboxHelper } from './sandbox-helper.ts';
/** What the controller calls on the platform's private `SandboxControl` entrypoint. */
type Control = Pick<
  SandboxControl,
  | 'reserve'
  | 'started'
  | 'heartbeat'
  | 'stopped'
  | 'sandboxHelper'
  | 'reserveSnapshot'
  | 'commitSnapshot'
  | 'authorizeSnapshot'
  | 'deleteSnapshot'
>;
type ControllerEnv = {
  SANDBOX: DurableObjectNamespace<SandboxController>;
  __VOID_SANDBOX_CONTROL: Control;
  /** The deployment's default image. */
  __VOID_SANDBOX_IMAGE?: string;
  /** The JSON of its other images by name, when it lists any. */
  __VOID_SANDBOX_IMAGES?: string;
  /** The deployment's size: a name, or the JSON of its numbers. */
  __VOID_SANDBOX_INSTANCE?: string;
};
/**
 * The controller's admission record for one run. `internet` and `instanceType`
 * are what the platform admitted the run with. `image` is what its container
 * started from. `admittedAt` is the last successful admission check.
 */
type Lease = {
  generation: string;
  phase: 'pending' | 'running' | 'stopped';
  /** Missing on leases from controllers that didn't report it. */
  internet?: boolean;
  instanceType?: SandboxInstanceType;
  image?: string | undefined;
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

const DENIALS = new Set(['concurrency', 'runtime_budget', 'snapshots', 'snapshot_unavailable']);
function denied(reason: string, message?: string): Error {
  // App SDKs before this reason map any `VOID_SANDBOX_unavailable` message to
  // SandboxUnavailableError, so they still get the documented error.
  if (reason === 'internet_disabled') {
    return new Error('VOID_SANDBOX_unavailable: internet_disabled');
  }
  if (reason === 'instance_type') {
    return new Error(`VOID_SANDBOX_unavailable: instance_type: ${message}`);
  }
  return new Error(`VOID_SANDBOX_${DENIALS.has(reason) ? reason : 'unavailable'}`);
}
function bounded<T>(operation: Promise<T>, ms = CONTROL_TIMEOUT_MS): Promise<T> {
  // Like the Promise.race it replaces, this accepts a stub that answers with a plain value.
  return within({ ms, reason: () => denied('unavailable') }, async () => operation);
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
  // What the current run was admitted with, and its image once it's known.
  #admitted: Pick<Lease, 'internet' | 'instanceType' | 'image'> = {};

  async #lease(): Promise<Lease | undefined> {
    return this.ctx.storage.get<Lease>(LEASE_KEY);
  }
  async #saveLease(lease: Lease): Promise<void> {
    await this.ctx.storage.put(LEASE_KEY, {
      generation: lease.generation,
      phase: lease.phase,
      internet: lease.internet,
      instanceType: lease.instanceType,
      image: lease.image,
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
              lease.instanceType,
            )
          : this.env.__VOID_SANDBOX_CONTROL[method](
              this.ctx.id.toString(),
              lease.generation,
              lease.internet,
              lease.instanceType,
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
      throw denied(result.reason, 'message' in result ? result.message : undefined);
    }
    // A platform that went back to a release without size limits doesn't check
    // the size. It could only go back while every plan had the default limit.
    const oversized =
      !reused && !result.instanceTypeChecked && lease.instanceType
        ? sandboxSizeLimitError(lease.instanceType, DEFAULT_SANDBOX_MAX_INSTANCE_TYPE)
        : null;
    if (oversized) {
      throw denied('instance_type', oversized);
    }
    return reused ? lease : { ...lease, admittedAt: Date.now() };
  }

  protected override get images(): SandboxImageReferences {
    const { __VOID_SANDBOX_IMAGE: image, __VOID_SANDBOX_IMAGES: images = '{}' } = this.env;
    return {
      ...(JSON.parse(images) as SandboxImageReferences),
      default: image ?? this.container.images.default,
    };
  }
  // Cloudflare's own Node image isn't in the container's map.
  protected override startImage(name: string): string {
    return this.images[name] === SANDBOX_NODE_IMAGE ? SANDBOX_NODE_IMAGE : super.startImage(name);
  }
  protected override entrypoint(image: string | undefined): Array<string> | undefined {
    return image === SANDBOX_NODE_IMAGE ? ['sleep', 'infinity'] : undefined;
  }
  // The lease holds it. A start saves its lease once it's admitted, so only a
  // container that restarts within an admitted run needs a write of its own.
  protected override async beforeBoot(image: string | undefined): Promise<void> {
    this.#admitted = { ...this.#admitted, image };
    const lease = await this.#lease();
    if (lease?.phase === 'running') {
      await this.#saveLease({ ...lease, image });
    }
  }
  // Only an admitted run's values, never the app's options: a container can
  // also restart while an adopted run is admitted.
  protected override get enableInternet(): boolean {
    return this.#admitted.internet ?? false;
  }
  protected override get startInstanceType(): SandboxInstanceType {
    return this.#admitted.instanceType ?? this.instanceType;
  }

  protected override async beforeStart(): Promise<void> {
    const size = this.env.__VOID_SANDBOX_INSTANCE ?? DEFAULT_SANDBOX_INSTANCE_TYPE;
    this.instanceType = (size.startsWith('{') ? JSON.parse(size) : size) as SandboxInstanceType;
    let lease = await this.#lease();
    if (lease?.phase === 'running' && this.container.running) {
      this.#admitted = lease;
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
    lease = {
      generation: crypto.randomUUID(),
      phase: 'pending',
      internet: super.enableInternet,
      instanceType: super.startInstanceType,
    };
    this.#admitted = lease;
    await this.#saveLease(lease);
    // A start that dies before it finishes still releases its reservation.
    await this.armAlarm();
    await this.#saveLease(await this.#admit('reserve', lease));
  }
  protected override async initialize(): Promise<void> {
    await super.initialize();
    if ((this.#admitted.image ?? this.images.default) === SANDBOX_NODE_IMAGE) {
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
  protected override async takeSnapshot(
    options: SandboxSnapshotOptions,
    replaces?: string,
  ): Promise<SandboxSnapshot> {
    const control = this.env.__VOID_SANDBOX_CONTROL;
    const image = (await this.#lease())?.image ?? this.images.default;
    const reserved = await bounded(control.reserveSnapshot(image, replaces));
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
    const commit = () => bounded(control.commitSnapshot(reserved.reservation, snapshot, replaces));
    const committed = await commit().catch(commit);
    if (!committed.ok) {
      throw denied(committed.reason);
    }
    return snapshot;
  }
  protected override async allowSnapshot(id: string): Promise<{ image: string } | null> {
    // A platform from before snapshots outlived their image allows only the
    // default image's, and doesn't say which image that was.
    const { default: image } = this.images;
    const result = await bounded(this.env.__VOID_SANDBOX_CONTROL.authorizeSnapshot(id, image));
    return result.ok ? { image: result.image ?? image } : null;
  }
  protected override async discardSnapshot(id: string): Promise<void> {
    await bounded(this.env.__VOID_SANDBOX_CONTROL.deleteSnapshot(id));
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
      const { image } = this.#admitted;
      await this.#saveLease({ ...(await this.#admit('started', lease)), image, phase: 'running' });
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
