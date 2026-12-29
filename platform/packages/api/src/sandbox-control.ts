import {
  DEFAULT_SANDBOX_INSTANCE_TYPE,
  isSandboxInstanceType,
  sandboxSizeLimitError,
} from '@void/deploy-core';
import type { SandboxInstanceType } from '@void/deploy-core';
import type { PlatformPlanDefinition } from '@void/platform/plans';
import { WorkerEntrypoint } from 'cloudflare:workers';
import { and, eq, sql } from 'drizzle-orm';
import type { SandboxSnapshot } from 'void/_sandbox-container';
import { getPlatformCapabilities } from './capabilities.ts';
import { createDb } from './db.ts';
import type { ApiEnv } from './env.ts';
import { withFeatureSettings } from './feature-settings.ts';
import { confirmFeatureSettings } from './installation-record.ts';
import { resolvePlan, resolvePlanLimits } from './plans.ts';
import { platformDisabled } from './platform-gate.ts';
import { admissionProtocol } from './provisioning/sandbox-controller.ts';
import type { SandboxControllerIdentity } from './provisioning/sandbox-controller.ts';
import { sandboxBlockKey } from './routing.ts';
import type { SandboxBoot, SandboxControlResult } from './sandbox-concurrency-counter.ts';
import { readSandboxDrainCheckpoint } from './sandbox-drain.ts';
import {
  downloadSandboxHelper,
  isVerifiedSandboxHelper,
  SANDBOX_HELPER_LAYER,
} from './sandbox-helper.ts';
import {
  authorizeSandboxSnapshot,
  commitSandboxSnapshot,
  deleteSandboxSnapshot,
  isSandboxSnapshot,
  reserveSandboxSnapshot,
} from './sandbox-snapshots.ts';
import type {
  SandboxSnapshotAuthorization,
  SandboxSnapshotOrigin,
  SandboxSnapshotReservation,
} from './sandbox-snapshots.ts';
import { deployments, projects, users } from './schema.ts';
import { REASON_SANDBOX_RUNTIME_EXCEEDED } from './suspension.ts';

const unavailable: SandboxControlResult = { ok: false, reason: 'unavailable' };
const validIdentifier = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 128;
const validBoot = ({ startedAt, snapshot }: SandboxBoot) =>
  Number.isSafeInteger(startedAt) && (snapshot === null || validIdentifier(snapshot));
const validImage = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 512;

/** What admission reads from a deployment's saved manifest. */
type StoredSandboxManifest = {
  sandbox?: { instanceType?: SandboxInstanceType; runtime?: { protocol?: unknown } };
};

/** One container run: the controller's Durable Object, and the start it's on. */
type SandboxRunIdentity = { instance: string; generation: string };

/** What a controller reports about a run that it asks to start or keep. */
type SandboxRunRequest = SandboxRunIdentity & {
  /** Whether it has internet access. Unknown for a run from before controllers reported it. */
  internet?: boolean | undefined;
  /** Its size. Unknown for a run from before sizes. */
  instanceType?: SandboxInstanceType | undefined;
  /** The container that runs. Not known before it starts, and controllers from 1.21 don't say. */
  boot?: SandboxBoot | undefined;
};

/** What a controller reports once a run's container is up. */
type SandboxStartedRun = SandboxRunRequest & {
  /** Its reservation was made within the reuse window. */
  reused: boolean;
};

/**
 * This entrypoint has no HTTP route. Only a platform-owned controller receives
 * its service binding; Cloudflare sets immutable identity props on that binding.
 * Never bind or return it (or the counter namespace) to a tenant Worker.
 */
export class SandboxControl extends WorkerEntrypoint<
  ApiEnv['Bindings'],
  SandboxControllerIdentity
> {
  private identity(): SandboxControllerIdentity | null {
    const props = this.ctx.props;
    return props &&
      validIdentifier(props.projectId) &&
      validIdentifier(props.deploymentId) &&
      validIdentifier(props.userId) &&
      validIdentifier(props.slug)
      ? props
      : null;
  }

  private instanceId(identity: SandboxControllerIdentity, instance: string): string {
    return JSON.stringify([identity.projectId, identity.deploymentId, instance]);
  }

  private counter(identity: SandboxControllerIdentity) {
    const namespace = this.env.SANDBOX_CONCURRENCY_COUNTER;
    return namespace.get(namespace.idFromName(`account:${identity.userId}`));
  }

  private async authorize(
    identity: SandboxControllerIdentity,
  ): Promise<
    | { ok: true; plan: PlatformPlanDefinition; slug: string; instanceType: SandboxInstanceType }
    | { ok: false; reason: 'runtime_budget' | 'unavailable' }
  > {
    if (
      this.env.PLATFORM_TRAFFIC_STATE === 'staging' ||
      this.env.PLATFORM_TRAFFIC_STATE === 'sandbox-drain' ||
      (await platformDisabled(this.env))
    ) {
      return { ok: false, reason: 'unavailable' };
    }
    const db = createDb(this.env.HYPERDRIVE.connectionString);
    const checkpoint = await readSandboxDrainCheckpoint(db);
    if (!checkpoint || checkpoint.state !== 'complete' || checkpoint.admission_protocol < 3) {
      return { ok: false, reason: 'unavailable' };
    }
    // One database snapshot resolves authority; routing KV is not an ownership
    // or plan cache. The controller serves the project's live deployment, or a
    // fresh prerender/cutover candidate under its deployment fence, when that
    // deployment uses it. `identity.deploymentId` names the controller: the
    // deployment that created it. Failed, abandoned and retained deployments
    // never authorize.
    const [authority] = await db
      .select({
        project: projects,
        deployment: deployments,
        owner: users,
        candidateFresh: sql<boolean>`CASE
          WHEN ${deployments.status} = 'prerendering'
            THEN ${deployments.updated_at} > now() - interval '10 minutes'
          WHEN ${deployments.status} = 'cutover'
            THEN ${deployments.updated_at} > now() - interval '90 minutes'
          ELSE false END`,
      })
      .from(projects)
      .innerJoin(deployments, eq(deployments.project_id, projects.id))
      .innerJoin(users, eq(users.id, projects.user_id))
      .where(
        and(
          eq(projects.id, identity.projectId),
          sql`((${deployments.status} = 'live' AND ${deployments.id} = ${projects.active_deployment_id})
            OR ${deployments.status} IN ('prerendering', 'cutover'))`,
          sql`COALESCE(${deployments.manifest}::jsonb #>> '{sandbox,runtime,controller}', ${deployments.id}) = ${identity.deploymentId}`,
        ),
      )
      .orderBy(sql`${deployments.id} = ${projects.active_deployment_id} DESC`)
      .limit(1);
    if (!authority) {
      return { ok: false, reason: 'unavailable' };
    }
    const { project, deployment, owner, candidateFresh } = authority;
    if (
      project.status !== 'active' ||
      project.user_id !== identity.userId ||
      owner.id !== identity.userId ||
      deployment.project_id !== project.id ||
      admissionProtocol(deployment) < 3 ||
      !(
        (deployment.status === 'live' && project.active_deployment_id === deployment.id) ||
        (candidateFresh &&
          (deployment.status === 'prerendering' || deployment.status === 'cutover'))
      )
    ) {
      return { ok: false, reason: 'unavailable' };
    }
    let manifest: StoredSandboxManifest | null;
    try {
      manifest = JSON.parse(deployment.manifest ?? 'null') as StoredSandboxManifest | null;
    } catch {
      return { ok: false, reason: 'unavailable' };
    }
    if (manifest?.sandbox?.runtime?.protocol !== 1 && manifest?.sandbox?.runtime?.protocol !== 2) {
      return { ok: false, reason: 'unavailable' };
    }
    if (
      owner.suspended_reason === REASON_SANDBOX_RUNTIME_EXCEEDED ||
      (await this.env.ROUTING.get(sandboxBlockKey(owner.id))) !== null
    ) {
      return { ok: false, reason: 'runtime_budget' };
    }
    if (owner.suspended_reason) {
      return { ok: false, reason: 'unavailable' };
    }
    return {
      ok: true,
      plan: await resolvePlan(db, owner.plan),
      slug: project.slug,
      instanceType: manifest.sandbox.instanceType ?? DEFAULT_SANDBOX_INSTANCE_TYPE,
    };
  }

  /**
   * The outbound network policy can't filter a container's traffic, so it
   * turns off Sandbox internet access. A controller from before admission
   * protocol 4 doesn't say whether its Sandbox has internet access.
   */
  private internetRefusal(internet: boolean | undefined): SandboxControlResult | null {
    if (this.env.PLATFORM_OUTBOUND_POLICY !== 'on' || internet === false) {
      return null;
    }
    return { ok: false, reason: internet === true ? 'internet_disabled' : 'redeploy' };
  }

  private async admit({
    action,
    instance,
    generation,
    internet,
    instanceType,
    reused,
    boot,
  }: Partial<SandboxStartedRun> &
    SandboxRunRequest & {
      action: 'reserve' | 'started' | 'heartbeat';
    }): Promise<SandboxControlResult> {
    const identity = this.identity();
    if (
      !identity ||
      !validIdentifier(instance) ||
      !validIdentifier(generation) ||
      (boot !== undefined && !validBoot(boot)) ||
      (instanceType !== undefined && !isSandboxInstanceType(instanceType))
    ) {
      return unavailable;
    }
    const refusal = this.internetRefusal(internet);
    if (refusal) {
      return refusal;
    }
    const counter = this.counter(identity);
    const id = this.instanceId(identity, instance);
    if (action === 'started' && reused === true) {
      // `reserve` just checked the plan's size and concurrency limits (0 means no limit).
      return counter.started(id, generation, 0, boot);
    }
    // Turning Sandboxes off keeps new ones from starting. One that runs continues, so its
    // heartbeats and snapshots don't depend on the setting.
    if (action !== 'heartbeat') {
      const env = await confirmFeatureSettings(await withFeatureSettings(this.env), 'sandbox');
      if (!getPlatformCapabilities(env).sandbox) {
        return unavailable;
      }
    }
    const authority = await this.authorize(identity);
    if (!authority.ok) {
      return authority;
    }
    const message = sandboxSizeLimitError(
      // Before sizes, every Sandbox started at its deployment's.
      instanceType ?? authority.instanceType,
      authority.plan.sandboxMaxInstanceType,
    );
    if (message) {
      return { ok: false, reason: 'instance_type', message };
    }
    const limit = authority.plan.limits.sandboxMaxConcurrentInstances;
    return action === 'reserve'
      ? counter.reserve(id, generation, limit, {
          projectId: identity.projectId,
          userId: identity.userId,
          slug: authority.slug,
        })
      : action === 'started'
        ? counter.started(id, generation, limit, boot)
        : counter.heartbeat(id, generation, limit, boot);
  }

  /** Reserves capacity for a run that is about to start. */
  reserve(run: SandboxRunRequest): Promise<SandboxControlResult> {
    return this.admit({ ...run, action: 'reserve' });
  }

  /**
   * Starts metering a reserved run. When the controller's `reserve` was
   * admitted within the reuse window (`reused`), the run starts without a
   * second authority check; the counter still requires that reservation, and
   * the next heartbeat checks authority again. `internet` is checked on
   * every call.
   */
  started(run: SandboxStartedRun): Promise<SandboxControlResult> {
    return this.admit({ ...run, action: 'started' });
  }

  heartbeat(run: SandboxRunRequest): Promise<SandboxControlResult> {
    return this.admit({ ...run, action: 'heartbeat' });
  }

  /**
   * The verified Sandbox helper binary for Node-image sandboxes. The platform
   * downloads it once per layer digest and keeps it in routing KV, so
   * container starts don't depend on Docker Hub. A stored copy that doesn't
   * match the pinned digest is replaced.
   */
  async sandboxHelper(): Promise<Uint8Array<ArrayBuffer>> {
    if (!this.identity()) {
      throw new Error('Invalid Sandbox controller identity.');
    }
    const key = `sandbox-helper:${SANDBOX_HELPER_LAYER}`;
    // The key names immutable bytes, so edge caches may keep them.
    const stored = await this.env.ROUTING.get(key, { type: 'arrayBuffer', cacheTtl: 86_400 });
    if (stored && (await isVerifiedSandboxHelper(new Uint8Array(stored)))) {
      return new Uint8Array(stored);
    }
    const helper = await downloadSandboxHelper();
    await this.env.ROUTING.put(key, helper);
    return helper;
  }

  /**
   * Reserves a snapshot record within the project's snapshot count. Taking a
   * snapshot needs the same authority as starting a run. An idle snapshot
   * names the one it `replaces`, and both count as one.
   */
  async reserveSnapshot({
    image,
    replaces,
    parent,
    diskMb,
  }: SandboxSnapshotOrigin & {
    image: string;
    replaces?: string | undefined;
  }): Promise<SandboxSnapshotReservation> {
    const identity = this.identity();
    if (
      !identity ||
      !validImage(image) ||
      (replaces !== undefined && !validIdentifier(replaces)) ||
      (parent !== undefined && parent !== null && !validIdentifier(parent)) ||
      (diskMb !== undefined && !Number.isSafeInteger(diskMb))
    ) {
      return { ok: false, reason: 'unavailable' };
    }
    const authority = await this.authorize(identity);
    if (!authority.ok) {
      return authority;
    }
    const db = createDb(this.env.HYPERDRIVE.connectionString);
    return reserveSandboxSnapshot(
      db,
      identity,
      image,
      authority.plan.limits.sandboxMaxSnapshots,
      replaces,
      { parent, diskMb },
    );
  }

  /**
   * Records the snapshot taken for a reservation (or drops the reservation
   * when it failed), within the project's snapshot storage. The snapshot it
   * `replaces` stays until the controller deletes it. Until then, the larger
   * of the two counts. A repeated commit returns the first one's outcome.
   */
  async commitSnapshot({
    reservation,
    snapshot,
    replaces,
  }: {
    reservation: string;
    snapshot: SandboxSnapshot | null;
    replaces?: string | undefined;
  }): Promise<SandboxControlResult> {
    const identity = this.identity();
    if (
      !identity ||
      !validIdentifier(reservation) ||
      (snapshot !== null && !isSandboxSnapshot(snapshot)) ||
      (replaces !== undefined && !validIdentifier(replaces))
    ) {
      return unavailable;
    }
    const db = createDb(this.env.HYPERDRIVE.connectionString);
    // The reservation was authorized; a commit only needs the owner's plan.
    const [owner] = await db
      .select({ plan: users.plan })
      .from(projects)
      .innerJoin(users, eq(users.id, projects.user_id))
      .where(eq(projects.id, identity.projectId))
      .limit(1);
    if (!owner) {
      return unavailable;
    }
    const { sandboxMaxSnapshotBytes } = await resolvePlanLimits(db, owner.plan);
    return commitSandboxSnapshot(
      db,
      this.env,
      identity,
      reservation,
      snapshot,
      sandboxMaxSnapshotBytes,
      replaces,
    );
  }

  /**
   * Whether this project may restore the snapshot, and which image it has: a
   * snapshot starts whatever a deploy did to that image since. Controllers from
   * 1.21 send their own `image` and take the entrypoint and helper from it, so
   * they only get a snapshot of that image.
   */
  async authorizeSnapshot(
    id: string,
    image?: string,
    mode?: 'inspect',
  ): Promise<SandboxSnapshotAuthorization> {
    const identity = this.identity();
    // oxlint-disable-next-line quality/no-known-value-widening -- Validate RPC arguments at runtime even when TypeScript callers see strings.
    if (!identity || !validIdentifier(id) || (image !== undefined && !validImage(image))) {
      return { ok: false, reason: 'unavailable' };
    }
    const db = createDb(this.env.HYPERDRIVE.connectionString);
    return authorizeSandboxSnapshot(db, identity, id, image, mode);
  }

  /** Deletes one of this project's snapshots. */
  async deleteSnapshot(id: string): Promise<SandboxControlResult> {
    const identity = this.identity();
    // oxlint-disable-next-line quality/no-known-value-widening -- Validate RPC arguments at runtime even when TypeScript callers see strings.
    if (!identity || !validIdentifier(id)) {
      return unavailable;
    }
    const db = createDb(this.env.HYPERDRIVE.connectionString);
    return deleteSandboxSnapshot(db, this.env, identity, id);
  }

  async stopped(
    ...[run, legacyGeneration]: [SandboxRunIdentity] | [string, string]
  ): Promise<void> {
    // Controllers deployed before sizes still need to release runs across an upgrade.
    const { instance, generation } =
      typeof run === 'string' ? { instance: run, generation: legacyGeneration } : run;
    const identity = this.identity();
    if (!identity || !validIdentifier(instance) || !validIdentifier(generation)) {
      throw new Error('Invalid Sandbox controller identity.');
    }
    // Teardown must remain available after deletion, suspension, ownership
    // transfer or DB outage. Props address only this controller's original
    // account and generation; it cannot free another controller's capacity.
    await this.counter(identity).stopped(this.instanceId(identity, instance), generation);
  }
}
