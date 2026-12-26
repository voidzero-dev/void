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
import { resolvePlan, resolvePlanLimits } from './plans.ts';
import { platformDisabled } from './platform-gate.ts';
import type { SandboxControllerIdentity } from './provisioning/sandbox-controller.ts';
import { sandboxBlockKey } from './routing.ts';
import type { SandboxControlResult } from './sandbox-concurrency-counter.ts';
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
import type { SandboxSnapshotReservation } from './sandbox-snapshots.ts';
import { deployments, projects, users } from './schema.ts';
import { REASON_SANDBOX_RUNTIME_EXCEEDED } from './suspension.ts';

const unavailable: SandboxControlResult = { ok: false, reason: 'unavailable' };
const validIdentifier = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 128;
const validImage = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 512;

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
      !getPlatformCapabilities(this.env).sandbox ||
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
      deployment.admission_protocol < 3 ||
      !(
        (deployment.status === 'live' && project.active_deployment_id === deployment.id) ||
        (candidateFresh &&
          (deployment.status === 'prerendering' || deployment.status === 'cutover'))
      )
    ) {
      return { ok: false, reason: 'unavailable' };
    }
    type SandboxManifest = {
      sandbox?: { instanceType?: SandboxInstanceType; runtime?: { protocol?: unknown } };
    };
    let manifest: SandboxManifest | null;
    try {
      manifest = JSON.parse(deployment.manifest ?? 'null') as SandboxManifest | null;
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

  private async admit(
    action: 'reserve' | 'started' | 'heartbeat',
    instance: string,
    generation: string,
    internet: boolean | undefined,
    instanceType: SandboxInstanceType | undefined,
  ): Promise<SandboxControlResult> {
    const identity = this.identity();
    if (
      !identity ||
      // oxlint-disable-next-line quality/no-known-value-widening -- Validate RPC arguments at runtime even when TypeScript callers see strings.
      !validIdentifier(instance) ||
      // oxlint-disable-next-line quality/no-known-value-widening -- Validate RPC arguments at runtime even when TypeScript callers see strings.
      !validIdentifier(generation) ||
      (instanceType !== undefined && !isSandboxInstanceType(instanceType))
    ) {
      return unavailable;
    }
    const refusal = this.internetRefusal(internet);
    if (refusal) {
      return refusal;
    }
    const authority = await this.authorize(identity);
    if (!authority.ok) {
      return authority;
    }
    const message = sandboxSizeLimitError(
      // An older controller starts every Sandbox at its deployment's size.
      instanceType ?? authority.instanceType,
      authority.plan.sandboxMaxInstanceType,
    );
    if (message) {
      return { ok: false, reason: 'instance_type', message };
    }
    const counter = this.counter(identity);
    const id = this.instanceId(identity, instance);
    const limit = authority.plan.limits.sandboxMaxConcurrentInstances;
    const result = await (action === 'reserve'
      ? counter.reserve(id, generation, limit, {
          projectId: identity.projectId,
          userId: identity.userId,
          slug: authority.slug,
        })
      : counter[action](id, generation, limit));
    return result.ok ? { ok: true, instanceTypeChecked: true } : result;
  }

  /**
   * `internet` is whether the Sandbox starts with internet access, and `instanceType` its size.
   * Older controllers omit them.
   */
  reserve(
    instance: string,
    generation: string,
    internet?: boolean,
    instanceType?: SandboxInstanceType,
  ): Promise<SandboxControlResult> {
    return this.admit('reserve', instance, generation, internet, instanceType);
  }

  /**
   * Starts metering a reserved run. When the controller's `reserve` was
   * admitted within the reuse window (`reused`), the run starts without a
   * second authority check; the counter still requires that reservation, and
   * the next heartbeat checks authority again. `internet` is checked on
   * every call. The arguments stay positional because controllers already
   * deployed call `started(instance, generation, reused)`.
   */
  async started(
    instance: string,
    generation: string,
    reused = false,
    internet?: boolean,
    instanceType?: SandboxInstanceType,
  ): Promise<SandboxControlResult> {
    if (reused !== true) {
      return this.admit('started', instance, generation, internet, instanceType);
    }
    const identity = this.identity();
    // oxlint-disable-next-line quality/no-known-value-widening -- Validate RPC arguments at runtime even when TypeScript callers see strings.
    if (!identity || !validIdentifier(instance) || !validIdentifier(generation)) {
      return unavailable;
    }
    const refusal = this.internetRefusal(internet);
    if (refusal) {
      return refusal;
    }
    // `reserve` just checked the plan's size and concurrency limits (0 means no limit).
    return this.counter(identity).started(this.instanceId(identity, instance), generation, 0);
  }

  heartbeat(
    instance: string,
    generation: string,
    internet?: boolean,
    instanceType?: SandboxInstanceType,
  ): Promise<SandboxControlResult> {
    return this.admit('heartbeat', instance, generation, internet, instanceType);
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
   * names the one it `replaces`, which doesn't count.
   */
  async reserveSnapshot(image: string, replaces?: string): Promise<SandboxSnapshotReservation> {
    const identity = this.identity();
    if (
      !identity ||
      // oxlint-disable-next-line quality/no-known-value-widening -- Validate RPC arguments at runtime even when TypeScript callers see strings.
      !validImage(image) ||
      // oxlint-disable-next-line quality/no-known-value-widening -- Validate RPC arguments at runtime even when TypeScript callers see strings.
      (replaces !== undefined && !validIdentifier(replaces))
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
    );
  }

  /**
   * Records the snapshot taken for a reservation (or drops the reservation
   * when it failed), within the project's snapshot storage. The snapshot it
   * `replaces` doesn't count, and is marked for deletion. A repeated commit
   * returns the first one's outcome.
   */
  async commitSnapshot(
    reservation: string,
    snapshot: SandboxSnapshot | null,
    replaces?: string,
  ): Promise<SandboxControlResult> {
    const identity = this.identity();
    if (
      !identity ||
      // oxlint-disable-next-line quality/no-known-value-widening -- Validate RPC arguments at runtime even when TypeScript callers see strings.
      !validIdentifier(reservation) ||
      (snapshot !== null && !isSandboxSnapshot(snapshot)) ||
      // oxlint-disable-next-line quality/no-known-value-widening -- Validate RPC arguments at runtime even when TypeScript callers see strings.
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
   * snapshot starts whatever a deploy did to that image since. Controllers
   * still send their default image, which older platforms compare.
   */
  async authorizeSnapshot(id: string, _image?: string): Promise<SandboxControlResult> {
    const identity = this.identity();
    // oxlint-disable-next-line quality/no-known-value-widening -- Validate RPC arguments at runtime even when TypeScript callers see strings.
    if (!identity || !validIdentifier(id)) {
      return unavailable;
    }
    const db = createDb(this.env.HYPERDRIVE.connectionString);
    return authorizeSandboxSnapshot(db, identity, id);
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

  async stopped(instance: string, generation: string): Promise<void> {
    const identity = this.identity();
    // oxlint-disable-next-line quality/no-known-value-widening -- Validate RPC arguments at runtime even when TypeScript callers see strings.
    if (!identity || !validIdentifier(instance) || !validIdentifier(generation)) {
      throw new Error('Invalid Sandbox controller identity.');
    }
    // Teardown must remain available after deletion, suspension, ownership
    // transfer or DB outage. Props address only this controller's original
    // account and generation; it cannot free another controller's capacity.
    await this.counter(identity).stopped(this.instanceId(identity, instance), generation);
  }
}
