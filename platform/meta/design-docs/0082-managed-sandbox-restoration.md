---
title: Managed Sandbox Restoration
status: implemented
---

# Managed Sandbox restoration

Managed Sandboxes on installed platforms run through a platform-owned Worker containing a fixed controller and pinned Cloudflare Sandbox SDK. Application code receives a restricted service interface. It does not receive the controller's Durable Object namespace, control-plane binding, or lifecycle hooks. Native Cloudflare deployments keep their separate SDK path.

The controller reserves concurrency before starting a container, records runtime only after confirmed startup, and releases it after confirmed shutdown. Durable generation identities fence stale lifecycle calls. Platform heartbeats enforce suspension and runtime budgets. Deployment, rollback, retention, cancellation, and project cleanup verify controller ownership; the earlier tenant-owned container drain remains an upgrade path for legacy installations.

## One controller per project

Each deployment first got its own controller Worker, Durable Object namespace and container application. Every redeploy started sandboxes from scratch, and retention deleted containers that the live app could still be using. Native Workers keep one namespace across deploys, so managed now matches them:

- The first Sandbox deploy records a controller deployment on the project (`projects.sandbox_controller_deployment_id`). Later deployments bind `__VOID_SANDBOX` to that controller and record it in their manifest as `sandbox.runtime.controller`. The controller and its container application keep the names that first deployment gave them.
- An existing project promotes its live deployment's controller instead of creating a new one, so running sandboxes and Durable Object state carry over. Older retained deployments keep their own controllers until retention evicts them, and rollback to them still works.
- A deploy uploads the controller again only when its source digest, image, instance type or identity changes. The update keeps the Durable Object namespace and adds no migration. Running containers restart; snapshots are how state survives an image change.
- **The image changes at upload, not at cutover.** Prerendering runs the candidate before it goes live, and its Sandboxes need its image, but one controller has one image. So from upload until the deploy finishes, the live app's Sandboxes run the candidate's image too. Every way a deploy can end without going live moves the controller back to the live deployment's image:
  - a failed or canceled deploy, through compensation;
  - an interrupted deploy, when recovery cleans up the candidate;
  - an interrupted cutover or rollback, when recovery replays the committed deployment, since `replayDeploymentCutover` makes the controller match it like every other external surface;
  - rollback itself, which points the controller at the target's image before it takes the project lock and back if it fails.
- An ownership transfer rebinds the controller to the new owner, which restarts running containers. A run's stop releases its slot in the counter of the account the controller was bound to when it started, so before the upload the previous owner's slots for the controller are released; otherwise they'd be held forever, and project deletion would find a controller bound to an owner the project no longer has.
- `SandboxControl` authorizes a controller when the live deployment, or a fresh prerender or cutover candidate, uses it. The identity props name the controller by the deployment that created it.
- Retention, failed deploys and the cleanup sweep never delete the project's controller. Project deletion removes it, its container application and its snapshots.
- Private previews still reject Sandbox apps, so the shared namespace never reaches one.

The controller runs the same `SandboxContainer` lifecycle as native deployments: idle rules, WebSockets and snapshots behave the same on both, and the controller adds only admission, plan limits, leases and snapshot ownership.

See [controller provisioning](../../packages/api/src/provisioning/sandbox-controller.ts), [legacy drain](../../packages/api/src/sandbox-drain.ts), and the [Sandbox guide](../../../docs/guide/sandboxes.md). Live Containers acceptance remains part of the [release procedure](../release-acceptance.md).
