---
description: 'Run commands, work with files, and connect to servers inside an isolated Cloudflare Sandbox.'
outline: deep
---

# Sandboxes

Use a Cloudflare Sandbox to run commands, work with files, and connect to servers from server code. Each Sandbox ID selects an isolated container.

## Requirements

Cloudflare deployments require [Workers Paid](https://dash.cloudflare.com/?to=/:account/workers/plans) and Containers access. Direct deployments that build an image need Docker. Locally, `void dev` runs without Docker, but sandboxes need it; see [Local development](#local-development). A team platform's runtime token needs Account / Containers: Edit and Account / Cloudchamber: Edit.

## Run a command

```ts
import { defineHandler } from 'void';
import { getSandbox } from 'void/sandbox';

export const POST = defineHandler(async (c) => {
  const sandbox = await getSandbox('default');
  const result = await sandbox.run(['node', '--version']);
  return c.json({
    exitCode: result.exitCode,
    stdout: new TextDecoder().decode(result.stdout),
  });
});
```

Importing from `void/sandbox` enables the required resources. Local development, direct Cloudflare deployments, and team platforms share the same runtime API.

## Local development

Sandboxes run in a container that `void dev` builds with Docker. Start Docker before the dev server to use them.

Without Docker, `void dev` still starts, and the rest of the app works as usual, so you can work on other routes and run its tests. The dev server prints this at startup:

```txt
[void] Docker isn't running, so sandboxes are unavailable. Start Docker and restart the dev server to use them.
```

Each `getSandbox()` call then rejects with `SandboxUnavailableError`:

```txt
SandboxUnavailableError: Docker isn't running, so sandboxes are unavailable in the dev server. Start Docker and restart the dev server.
```

Start Docker and restart the dev server to use sandboxes again.

## Runtime API

`getSandbox(id, options)` resolves a Sandbox without starting it. The first command, file operation, or port request starts the container. IDs contain 1–63 characters and are lowercased by default; pass `normalizeId: false` to preserve case.

```ts
import { getSandbox } from 'void/sandbox';

const sandbox = await getSandbox(`user-${user.id}`, {
  inactivityTimeoutMs: 10 * 60 * 1000,
  enableInternet: false,
});
const result = await sandbox.run(['node', '--version'], {
  signal: AbortSignal.timeout(5_000),
});
```

Commands take an executable and arguments as an array. For shell syntax, explicitly run `['sh', '-c', command]`. Execution options include `cwd` (default `/workspace`), `env`, `user`, `signal`, `pty`, `stdin`, `stdout`, and `stderr`.

Sandbox operations return promises. `run()` resolves with `stdout` and `stderr` as `ArrayBuffer`s and the command's exit code. Usage limits reject with [`UsageLimit`](#usage-limits); other failures reject normally.

`exec()` resolves with a process. Await `process.output()` to collect its output and exit code, or read the streams and await `process.exitCode`. Waiting for completion keeps a long command active during pauses in its output; unattended background commands can stop when the Sandbox becomes idle (see [Idle stops](#idle-stops)). A runtime limit can reject completion after a command has successfully started.

Use `stdin: 'pipe'` for a writable input stream. `kill(signal?)` stops a process, and `resize(cols, rows)` resizes its terminal.

File operations live under `sandbox.files`: `readFile`, `writeFile`, `stat`, `lstat`, `readDirectory`, `mkdir`, `rename`, and `remove`. Await `readFile()` to receive a streaming `Response`, then use `.text()`, `.arrayBuffer()`, or `.body`. `writeFile()` accepts text, binary data, or a byte stream. Relative file paths require an explicit `cwd` option.

To reach a server inside the container, await `sandbox.fetch(port, new Request(url))`. `sandbox.running()` checks whether the container is running; `sandbox.destroy()` stops it.

`sandbox.fetch()` also supports WebSocket upgrade requests, on native Cloudflare and managed Void deployments alike. Return its response from your Worker handler to connect the client to the container:

```ts
import { defineHandler } from 'void';
import { getSandbox } from 'void/sandbox';

export const GET = defineHandler(async (c) => {
  const sandbox = await getSandbox('default');
  return sandbox.fetch(3000, c.req.raw);
});
```

Managed WebSockets need an upgraded platform and a fresh deployment. Upgrade the platform with `void platform upgrade`, then redeploy the app. Until then, a platform that hasn't been upgraded answers WebSocket upgrades with a plain `404 Not found` response, and deployments made before the upgrade reject them with `SandboxUnavailableError`.

`getSandbox()` options include `inactivityTimeoutMs` (default ten minutes, maximum six hours), `enableInternet` (default `false`), string `labels`, [`image`](#images), [`instanceType`](#sizes), and the [snapshot](#snapshots) options `snapshot` and `snapshotOnIdle`. Internet access, labels, image, size and snapshots take effect on the next container start. `binding` selects a custom native binding; managed platforms use the configured binding.

A Void platform can turn off Sandbox internet access with its [outbound network policy](./platform/administration/operations.md#outbound-sandboxes). On such a platform, calls to a Sandbox started with `enableInternet: true` reject with `SandboxUnavailableError`. Start it without `enableInternet`. If the platform turned the policy on after your last deploy, your Sandboxes are refused until you redeploy, and `void project status` says so.

For code that runs on both deployment targets, use `getSandbox()`. Direct access through `c.env.SANDBOX` is available only on local and native Cloudflare deployments.

## Sizes

A larger Sandbox costs more for as long as it runs, so give a heavy task a larger one and keep the rest small. Pick the size with `instanceType`:

```ts
import { defineHandler } from 'void';
import { getSandbox } from 'void/sandbox';

export const POST = defineHandler(async (c) => {
  const { user, heavy } = await c.req.json<{ user: string; heavy: boolean }>();
  const sandbox = await getSandbox(`build-${user}`, {
    instanceType: heavy ? 'standard-4' : 'basic',
  });
  const result = await sandbox.run(['npm', 'run', 'build']);
  return c.json({ exitCode: result.exitCode });
});
```

These are [Cloudflare's sizes](https://developers.cloudflare.com/containers/platform/limits/):

| `instanceType` | vCPU | Memory  | Disk  |
| -------------- | ---- | ------- | ----- |
| `lite`         | 1/16 | 256 MiB | 2 GB  |
| `basic`        | 1/4  | 1 GiB   | 4 GB  |
| `standard-1`   | 1/2  | 4 GiB   | 8 GB  |
| `standard-2`   | 1    | 6 GiB   | 12 GB |
| `standard-3`   | 2    | 8 GiB   | 16 GB |
| `standard-4`   | 4    | 12 GiB  | 20 GB |

For any other size, pass all three numbers:

```ts
await getSandbox(`report-${id}`, {
  instanceType: { vcpu: 1, memoryMib: 8192, diskMb: 10_000 },
});
```

The smallest size is 0.0625 vCPU, 256 MiB and 2,000 MB, and `memoryMib` and `diskMb` are whole numbers. `getSandbox()` rejects anything else with a `TypeError`. Cloudflare allows up to 8 vCPU, 24 GiB and 40 GB unless it raised the limit for your account. Above that, the first operation rejects with `SandboxLimitError` and Cloudflare's reason, such as `Container exceeds account limits (vcpu: 9 requested, no more than 8)`.

Without `instanceType`, a Sandbox has the size in [`void.config.ts`](#configuration), or `lite`. A Sandbox keeps the size it started with until it stops. If you ask for another size while it runs, its next start uses it. To switch now, call `destroy()` first, which also discards its files.

Pass the same `instanceType` everywhere your app gets that Sandbox. A `getSandbox()` call that leaves it out resets the size to the default for the next start. With [`snapshotOnIdle`](#snapshots), that start fails when the saved files don't fit on the default disk.

On a Void platform, the account's plan limits the size. A larger Sandbox doesn't start, and the operation rejects with `SandboxLimitError`:

```txt
SandboxLimitError: This Sandbox asks for standard-4, and the plan allows up to standard-2.
```

Catch it to try a smaller size:

```ts
import { getSandbox, SandboxLimitError } from 'void/sandbox';

async function build(user: string, instanceType: 'standard-4' | 'basic') {
  const sandbox = await getSandbox(`build-${user}`, { instanceType });
  return sandbox.run(['npm', 'run', 'build']);
}

export async function buildWithFallback(user: string) {
  try {
    return await build(user, 'standard-4');
  } catch (error) {
    if (error instanceof SandboxLimitError && error.reason === 'instance_type') {
      return build(user, 'basic');
    }
    throw error;
  }
}
```

If the size in `void.config.ts` is over the plan's limit, `void deploy` stops with the same message. When an administrator lowers the limit, larger Sandboxes that already run stop within about 30 seconds.

`void dev` checks sizes but doesn't apply them: each Sandbox can use your whole machine.

Picking a size in code needs an upgraded platform and a fresh deployment. Until then, the `instanceType` option rejects with `SandboxUnavailableError`. Upgrading the platform to the release with sizes stops every Sandbox of an app until you [deploy the app again](./platform/installation/maintenance.md#upgrade-the-platform).

## Images

An app can run up to 10 images and pick one for each Sandbox. List the others by name in `void.config.ts`, next to the default:

```ts
import { defineConfig } from 'void/config';

export default defineConfig({
  sandbox: {
    // The default.
    image: './sandboxes/node.Dockerfile',
    platformImage: 'registry.cloudflare.com/<account-id>/node@sha256:<digest>',
    // The others, by name.
    images: {
      python: {
        image: './sandboxes/python.Dockerfile',
        platformImage: 'registry.cloudflare.com/<account-id>/python@sha256:<digest>',
      },
      browser: {
        image: './sandboxes/browser.Dockerfile',
        platformImage: 'registry.cloudflare.com/<account-id>/browser@sha256:<digest>',
      },
    },
  },
});
```

Then name one in `getSandbox()`:

```ts
import { defineHandler } from 'void';
import { getSandbox } from 'void/sandbox';

export const POST = defineHandler(async (c) => {
  const { user, script } = await c.req.json<{ user: string; script: string }>();
  // The image is part of the ID, so each user has one Sandbox per language.
  const sandbox = await getSandbox(`python-${user}`, { image: 'python' });
  const result = await sandbox.run(['python3', '-c', script]);
  return c.json({ exitCode: result.exitCode });
});
```

Without `image`, or with `image: 'default'`, a Sandbox starts from the default. Each listed image takes the same fields as the default: `image`, `imageBuildContext` and `platformImage`. A name starts with a lowercase letter and has up to 32 lowercase letters, digits and hyphens. Every image [needs the helper](#configuration).

Your editor knows the names once `void dev` or `void prepare` has run. A name that comes from a request is a plain string for TypeScript, so cast it:

```ts
import type { SandboxImageName } from 'void/sandbox';

const { user, language } = await c.req.json<{ user: string; language: string }>();
const sandbox = await getSandbox(`${language}-${user}`, {
  image: language as SandboxImageName,
});
```

`getSandbox()` checks it against the list before anything starts:

```txt
TypeError: Unknown Sandbox image "pyton". This deployment lists default, browser and python. Add it to sandbox.images in void.config.ts.
```

A Sandbox keeps the image it started from until it stops. If you ask for another while it runs, its next start uses it. To switch now, call `destroy()` first. With the image in the ID, as above, you never need to switch.

`void dev` builds every listed image when it starts. `void deploy --platform cloudflare` builds and pushes them all.

On a Void platform, each image needs its own `platformImage`, [pushed to the platform's registry](#configuration). Cloudflare's 50 GB of image storage is for the whole account, so all projects on the platform share it. Void never deletes an image. Keep each one until no deployment you'd roll back to lists it: a rollback can stop when one of its images is gone, and then leaves the live app as it is. It doesn't always notice, because Cloudflare can go on using a deleted image for a while.

Several images need an upgraded platform and a fresh deployment. `void deploy` stops before the build on an older platform.

## Usage limits

Sandbox limits reject with `SandboxLimitError`, which extends `UsageLimit` from `void/limits`. The error includes `resource: 'sandbox'` and a `reason` of `concurrency`, `runtime_budget`, `snapshots` or [`instance_type`](#sizes). Void route handlers and Pages actions automatically send a structured HTTP 429 when the error is left uncaught.

On a managed platform, a running Sandbox is checked against its limits about every 30 seconds, so a limit can take that long to stop it. A brief platform outage doesn't stop it. See [Sandbox limits](./platform/administration/plans.md#sandbox-limits).

Use `instanceof UsageLimit` to optionally handle both AI and Sandbox limits, or `instanceof SandboxLimitError` for Sandbox-specific handling:

```ts
import { defineHandler } from 'void';
import { UsageLimit } from 'void/limits';
import { getSandbox } from 'void/sandbox';

export const POST = defineHandler(async (c) => {
  const sandbox = await getSandbox('default');
  try {
    const result = await sandbox.run(['node', 'task.mjs']);
    return c.json({ exitCode: result.exitCode });
  } catch (error) {
    if (error instanceof UsageLimit) {
      return error.response({
        message: 'Execution is temporarily unavailable. Try again shortly.',
      });
    }
    throw error;
  }
});
```

Keep user input available so it can be retried. Checking `running()`, stopping a process, and `destroy()` remain available after a usage limit.

## Idle stops

A Sandbox stops once it has been idle for `inactivityTimeoutMs`. It is in use while your app is waiting on it:

- an operation such as `run()`, a file operation or `sandbox.fetch()` is in progress;
- your app awaits `process.exitCode` or `process.output()`, or writes to `stdin`;
- a response body from `sandbox.fetch()` or `readFile()` is still being read;
- a WebSocket from `sandbox.fetch()` is open.

Output alone doesn't count, even output your app reads. When you stream a long command's output, also await `process.exitCode` to keep the Sandbox running. Dropping the process without awaiting it ends that use. The timeout starts again when the last use ends.

Native and managed deployments follow these rules alike. Cloudflare's [container inactivity timeout](https://developers.cloudflare.com/durable-objects/api/container/) stays as a backstop, one minute after Void's.

## State persistence

`getSandbox(id)` selects the same Durable Object for that ID in every deployment of the app, so a redeploy keeps running Sandboxes. On native Cloudflare, running Sandboxes also keep running when a deploy changes an image or the default size: they move to it at their next start. On a managed platform, such a deploy or rollback can restart running containers when it goes live, also those on images that didn't change; use [snapshots](#snapshots) to keep files across it. So can the first deploy after a platform upgrade that changes the Sandbox controller. Such a deploy prerenders with Sandboxes of its own, which start empty and are deleted after the deploy goes live or fails. A deploy that fails or is canceled before it goes live leaves running Sandboxes alone. One that fails while going live can restart them twice: onto its image, then back.

On a managed platform, each project has one Sandbox controller, created by its first Sandbox deploy. After a platform upgrade, the next deploy keeps the live deployment's Sandboxes and their Durable Object storage, though their containers restart if the upgrade changed the controller. Deployments from before the upgrade keep their own Sandboxes until they're evicted, so rolling back to one reconnects to those.

Files, running processes, and listening servers last only as long as the container. It can stop after inactivity, crash, or restart. Use [snapshots](#snapshots) to keep a prepared filesystem, and save anything else you need in your database, KV, or R2. Deleting a project on a Void platform removes its Durable Objects and containers, and the platform's hourly cleanup deletes its snapshots.

## Snapshots

A snapshot saves a running Sandbox's filesystem. Any Sandbox of the same app can start from it, so you can prepare an environment once and reuse it:

```ts
import { defineHandler } from 'void';
import { getSandbox } from 'void/sandbox';

// Prepare a template once and save it.
export const POST = defineHandler(async (c) => {
  const template = await getSandbox('template');
  await template.run(['git', 'clone', 'https://github.com/example/app', '/workspace/app']);
  await template.run(['npm', 'ci'], { cwd: '/workspace/app' });
  const snapshot = await template.snapshot({ name: 'app-deps' });
  // { id: '…', size: 412000000, name: 'app-deps' }
  return c.json(snapshot);
});

// Start each user's Sandbox from it, with dependencies already installed.
export const PUT = defineHandler(async (c) => {
  const { snapshotId, user } = await c.req.json<{ snapshotId: string; user: string }>();
  const sandbox = await getSandbox(`user-${user}`, { snapshot: snapshotId });
  const result = await sandbox.run(['npm', 'test'], { cwd: '/workspace/app' });
  return c.json({ exitCode: result.exitCode });
});
```

A snapshot holds the files, not memory or running processes. A restored container runs its entrypoint again, so start your servers again after a restore. The `snapshot` option applies whenever that Sandbox's container starts; a container that's already running isn't replaced. If the snapshot can't be restored, for example because it was deleted, expired or needs a larger disk, the operation rejects with `SandboxUnavailableError` instead of starting an empty Sandbox.

To keep a Sandbox's files across idle stops, pass `snapshotOnIdle: true`. This option is experimental. In one test on Cloudflare, saving 3 GB took 14 seconds and 5 GB took up to 20, and both finished before the Sandbox stopped. The Sandbox takes a snapshot just before it stops for inactivity, and its next start restores it. It keeps one such snapshot, replacing it on each idle stop. Crashes and usage limits don't take one. `destroy()` discards it, so the next start begins without it. With a `snapshot` option as well, that snapshot seeds the first start; after that the idle snapshot, which descends from it, takes precedence. A start restores the idle snapshot only while the `snapshot` option is still the one it descends from. Pass a different `snapshot`, or none, and the next start uses that option or the image instead, even if the container was running when you changed it. The idle snapshot is kept until the next idle stop replaces it, so passing the original `snapshot` again before then restores it. The files come back after a deploy, until the Sandbox is destroyed or your app asks for a different [image](#images). A deploy that renames an image or takes it off the list counts as asking for a different one. Asking for the first image again before the next idle stop brings the files back, so after a rename, put the old name back before then. See [Downgrading to 1.21](#downgrading-to-1-21) for what happens to them on earlier releases. Turning `snapshotOnIdle` off keeps the last idle snapshot until `destroy()`, and turning it back on restores it.

When the saved files can't be restored, the start fails instead of losing them. For example, 3 GB of files don't fit on the 2 GB disk of a `lite` Sandbox:

```txt
SandboxUnavailableError: The files this Sandbox saved need more than 2 GB of disk. They stay saved. Ask for a larger instanceType, or call destroy() to start empty.
```

The files stay saved when Cloudflare has no capacity, too. Only when the saved copy itself is gone, because it expired or was deleted, does the Sandbox start as it would without `snapshotOnIdle`: from the image, or from the `snapshot` option.

A snapshot carries the whole system of the image it was taken from. It still starts after a deploy that changes that image or takes it off the list, with the old image's tools. After you update an image, take new snapshots, and `destroy()` a Sandbox to move it to the new image, which discards its files. Pass `snapshot` or [`image`](#images), not both: the snapshot already has its image.

A restored Sandbox also keeps the helper its snapshot was saved with, except with a platform's managed Node.js image, which gets the platform's own at every start.

Snapshots expire 30 days after they're taken or last restored, and each can hold up to 20 GB. Delete one you no longer need with `deleteSandboxSnapshot(id)`:

```ts
import { deleteSandboxSnapshot } from 'void/sandbox';

await deleteSandboxSnapshot(snapshotId);
```

On a managed platform, snapshots belong to the project and the platform checks each one:

- A project keeps 10 snapshots and 20 GB of them by default. Taking one more rejects with `SandboxLimitError` with the reason `snapshots`. See [Sandbox limits](./platform/administration/plans.md#sandbox-limits).
- A snapshot taken after a restore stores only what changed, but counts with everything it's built on. What several snapshots still share counts once, and a snapshot never counts for more than the disk it was taken on. If other snapshots are built on it, deleting it frees only the data they don't use.
- Idle snapshots count toward both limits, one per Sandbox. Each idle stop replaces the previous one, and the platform deletes that. Until then, the larger of the two counts toward the storage limit.
- If a new idle snapshot doesn't fit, the Sandbox stops without it. The previous one is what comes back, without the changes since. The app isn't told, but its [log](#logs) says which limit was reached and what the project would use. Delete snapshots you don't need, or `destroy()` Sandboxes whose files you don't need.
- A deleted snapshot can't be restored anymore. A Sandbox that already runs from it keeps working and can still save its files. This needs a deploy after the platform was upgraded.
- A Sandbox can start only from its own project's snapshot. The platform rejects any other snapshot with `SandboxUnavailableError`.
- Snapshots need an upgraded platform and a fresh deployment. Until then, snapshot calls and options reject with `SandboxUnavailableError`.

On native Cloudflare deployments, a Worker has no API token, so `deleteSandboxSnapshot()` throws `SandboxUnavailableError`. Run `cf containers snapshots delete <id>` instead, or let the snapshot expire. Don't delete one that a running Sandbox started from: its next snapshot then fails, also with `snapshotOnIdle`, and the files changed since are lost. Cloudflare refuses to delete a snapshot that others are built on until those are gone. Without a token, a replaced or destroyed idle snapshot also stays in your account until it expires. Deleting a snapshot doesn't take effect at once: in a test, Sandboxes could still start from one up to three minutes after it was gone from Cloudflare's list.

### Downgrading to 1.21 {#downgrading-to-1-21}

`void` 1.21 supports only the default image. What happens to saved files depends on which version of the Sandbox controller the app runs.

**If you roll back only the platform**, the app keeps its newer controller. Apps with several images can't start Sandboxes, but `destroy()` still deletes saved files, including those from named images. See [Rolling back a platform with Sandboxes](./platform/installation/maintenance.md#sandboxes).

**If you redeploy the app with Void 1.21**, its older controller can't see or delete idle snapshots saved from named images. After you upgrade, requesting the same image restores those files. To delete them, call `destroy()` before the downgrade or after the upgrade, before reusing the Sandbox ID.

If a named Sandbox was still running when you downgraded and 1.21 saved newer files for it, Void restores the newer files instead. If 1.21 then saved the default image under that ID, the named image starts empty.

## Native and managed deployments

The runtime API, idle stops, state, WebSockets and snapshots work the same on both. These differ:

|                         | Native Cloudflare                            | Managed platform                                                 |
| ----------------------- | -------------------------------------------- | ---------------------------------------------------------------- |
| Default image           | Node.js 26 on Debian Trixie                  | Node.js 24 on Debian Trixie, Cloudflare's managed image          |
| Custom images           | Built from your Dockerfiles on deploy        | A digest-pinned `platformImage` each, in the platform's registry |
| Size limit              | Your Cloudflare account's                    | The plan's, then the platform's Cloudflare account's             |
| `c.env.SANDBOX`         | Available                                    | Use `getSandbox()`                                               |
| Usage limits            | Your Cloudflare account's                    | The platform's plan, checked about every 30 seconds              |
| `deleteSandboxSnapshot` | Throws; use `cf containers snapshots delete` | Deletes the snapshot                                             |
| New features            | Update `void` and redeploy                   | Upgrade the platform, then redeploy                              |

## Performance

- **Reuse a Sandbox.** A cold start pays for the container start and, on a managed platform, one admission check. Later operations on a running Sandbox skip both. Keep one Sandbox per user or thread instead of creating one per request.
- **Prepare once, snapshot, restore.** Starting from a snapshot is faster than installing dependencies after every start.
- **Use a WebSocket for long streams.** One `sandbox.fetch()` WebSocket carries a control channel or tunneled traffic without a request per message.
- **Add flow control to bulk WebSocket traffic.** The Sandbox's Durable Object relays each WebSocket so it can track use, and it can't pause a sender. If one side falls more than 16 MiB behind, it closes both sides with code `1013` (try again later). Have the receiver acknowledge chunks, and send the next chunk after an acknowledgement.
- **Keep heavy relays to a few Sandboxes.** An app's Sandboxes can share a Worker isolate and its 128 MB of memory. Several Sandboxes relaying at full speed at once can run that out, which restarts the isolate and closes their connections.

## Logs

Your app gets most Sandbox errors as rejections. What happens between its calls goes to the log instead, for example when `snapshotOnIdle` can't save the files before an idle stop. Read these entries with your app's own logs:

```sh
void project logs --filter void/sandbox
```

- **Native Cloudflare:** the Sandbox runs in your app's Worker, so its entries are in that Worker's logs. `void project logs` shows them live and keeps no history.
- **Managed platform:** the entries are in your app's log history. They belong to the project, not to one deployment, so `--deployment` and `void platform deployment logs` leave them out. A background check that crashes shows as an entry without a message; drop `--filter` to see it. With [minimal runtime logs](./platform/installation/cli.md#runtime-logs), an entry shows only its level, so `--filter` can't find it.

On a platform upgraded from a release without these entries, an app's Sandboxes start logging when a deploy next updates their controller. That's the first deploy after an upgrade that changes the controller, or one that changes the Sandbox image or default size. Other deploys leave the controller alone, because updating it restarts running Sandboxes. Older deployments that [keep their own Sandboxes](#state-persistence) log nothing.

## Configuration

The default environment provides Node.js 26 on Debian Trixie. Managed platform deploys use Cloudflare's managed `cloudflare/debian-trixie` image, which provides Node.js 24.

Use `void.config.ts` for a custom image, or to change the size of every Sandbox whose code doesn't [pick one](#sizes):

```ts
import { defineConfig } from 'void/config';

export default defineConfig({
  sandbox: {
    image: './Dockerfile.sandbox',
    platformImage: 'registry.cloudflare.com/<account-id>/sandbox@sha256:<digest>',
    instanceType: 'standard-1',
  },
});
```

See the [configuration reference](../reference/config.md#sandbox) for binding names, image settings, and container sizes.

Custom images must include the helper matching Void's installed Sandbox SDK version. The SDK image supplies this binary, but is not a runnable environment itself:

```dockerfile
FROM node:26.12.1-trixie-slim
COPY --from=docker.io/cloudflare/sandbox:1.0.3 /usr/local/bin/sandbox-shim /usr/local/bin/sandbox-shim
WORKDIR /workspace
CMD ["sleep", "infinity"]
```

For a managed platform, push your custom image to that platform account's Cloudflare registry and set `platformImage` to its digest-pinned reference. If `image` is already a Cloudflare registry reference, it also becomes the default `platformImage`. External registries and mutable tags are not supported. See [Cloudflare's image management guide](https://developers.cloudflare.com/containers/guides/image-management/#push-images-to-the-cloudflare-registry).

## Deployment

`void deploy --platform cloudflare` builds native images and deploys the Sandbox alongside the application. `void deploy` on a connected Void Platform applies the platform's Sandbox size, concurrency and runtime limits.
