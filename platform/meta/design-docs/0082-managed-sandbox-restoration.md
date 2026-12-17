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
- The project's controller is uploaded again only when its source digest, image, instance type or identity changes. The update keeps the Durable Object namespace and adds no migration. Running containers restart; snapshots are how state survives an image change.
- **The image changes at cutover, not at upload.** One controller has one image, and changing it restarts every running container, but prerendering runs the deploy before it goes live. So a deploy whose setup differs from the project's controller (source digest, image, instance type or owner) uploads a candidate controller, `void-sb-<project>-<deployment>`, and prerenders with it. Its Sandboxes start empty and live Sandboxes keep running.
  - Only cutover and rollback, under the project lock, move the project's controller to a deployment's setup and the project's current owner. For a candidate deployment they then rebind its Worker to the project's controller, through a settings PATCH that inherits every other binding, and record the project's controller in the manifest last, with `cleanupComplete: false`. Each step repeats safely, so an interrupted cutover leaves the deployment naming its candidate, and recovery's replay finishes it.
  - Custom Durable Object hosts bind the project's controller, even for a candidate deployment. They serve the live app from the moment they move, which is before cutover rebinds the Worker, and with the candidate bound they would reach a controller the deploy deletes after go-live.
  - The deploy deletes the candidate after it goes live, best effort, so a failed delete of private state never fails go-live. The hourly cleanup retries a live deployment that still carries the `cleanupComplete: false` marker.
  - A deploy that ends before cutover never touched the live controller. Compensation and expiry recovery delete its candidate by deployment id, and the hourly cleanup deletes the candidate of a deploy the next deploy's precheck reaped. Cloudflare refuses to delete a controller that a Worker binds, so before it deletes the controller of a deployment that is neither active nor retained, the hourly cleanup deletes that deployment's own Worker. A failed, canceled or evicted deployment keeps its Worker only when the delete that ended it failed. The controller delete itself stays unforced, so a binding nothing expects still stops it.
  - A failure inside cutover after the switch is undone like every other external surface: compensation replays the live deployment, which moves the controller back. A rollback reads the outgoing deployment's setup under the lock before its switch, and its undo puts the controller back on it.
- Cloudflare's container API names images per application (`Container.images`, `start({ image })`), so a candidate image could instead be a second image of the project's application, with no candidate controller. That needs live checks that adding an image leaves running containers alone, and it isn't built.
- An ownership transfer rebinds the controller to the new owner, which restarts running containers. A run's stop releases its slot in the counter of the account the controller was bound to when it started, so before the upload the previous owner's slots for the controller are released; otherwise they'd be held forever, and project deletion would find a controller bound to an owner the project no longer has. The rebind runs under the project lock and cutover reads the owner under the same lock, so a deploy racing a transfer goes live with its own image and the new owner. A candidate keeps the owner it was uploaded with until it's deleted.
- `SandboxControl` authorizes a controller when the live deployment, or a fresh prerender or cutover candidate, uses it. The identity props name the controller by the deployment that created it.
- Retention, failed deploys and the cleanup sweep never delete the project's controller. Project deletion removes it, its container application and its snapshots.
- Private previews still reject Sandbox apps, so the shared namespace never reaches one.

The controller runs the same `SandboxContainer` lifecycle as native deployments: idle rules, WebSockets and snapshots behave the same on both, and the controller adds only admission, plan limits, leases and snapshot ownership.

See [controller provisioning](../../packages/api/src/provisioning/sandbox-controller.ts), [legacy drain](../../packages/api/src/sandbox-drain.ts), and the [Sandbox guide](../../../docs/guide/sandboxes.md). Live Containers acceptance remains part of the [release procedure](../release-acceptance.md).
