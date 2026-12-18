/**
 * Upload a Worker version from a Cloudflare Build Output through the Workers API:
 *
 *   POST /accounts/{account}/workers/workers {name}               (a deploy's guarded create)
 *   container images: docker login → docker push → image preparation
 *   assets: upload session → buckets → completion token (BLAKE3 hashes)
 *   POST /accounts/{account}/workers/workers/{worker}/versions[?deploy=true]   (JSON, base64 modules)
 *
 * This is the only upload endpoint that accepts a version ID as the source of an inherited
 * binding, so a pinned upload keeps the live version's secrets rather than the latest upload's.
 *
 * The Build Output is read through `readBuildOutput`, which validates it against
 * `@cloudflare/config`'s schema, and Cloudflare's replies are read through the named types below.
 */
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import {
  getWorkerAssetsDir,
  getWorkerBundleDir,
  readBuildOutput,
} from '@cloudflare/build-output-utils';
import { convertToWranglerConfig } from '@cloudflare/config';
import type { ParsedBuildOutputWorkerConfig } from '@cloudflare/config';
import type { CloudflareVersionActivationOptions } from '@void/deploy-cloudflare';
import {
  CLOUDFLARE_UNKNOWN_ASSET_TYPE,
  CloudflareApiError,
  CloudflareApiTimeoutError,
  apiPath,
  cloudflareAssetHash,
  encodeWorkerVersionBody,
  prepareContainerImage,
  readCloudflareRegistryCredentials,
  uploadCloudflareAssets,
} from '@void/deploy-cloudflare/api';
import type {
  CloudflareApi,
  CloudflareAssetManifest,
  CloudflareUnsafeWorkerBinding,
  CloudflareWorkerBinding,
  CloudflareWorkerContainer,
  CloudflareWorkerModule,
  CloudflareWorkerPlacement,
  CloudflareWorkerScript,
} from '@void/deploy-cloudflare/api';
import { deadline, retry, sleep } from '@void/deploy-core/async';
import { createHasher } from 'blake3-jit';
import mime from 'mime';
import { extname, join, relative, toSlash } from 'pathslash';
import { cloudflareAssetIgnore } from '../shared/cloudflare-asset-ignore.ts';
import { workerAssetFiles } from '../shared/worker-assets.ts';
import type { CfBuildOutput } from './cf-build-output.ts';
import { safePositional } from './cf-command-values.ts';
import {
  isUnsafeBuildOutputBinding,
  knownUploadBinding,
  unsafeUploadBinding,
} from './cloudflare-upload-bindings.ts';
import type { ContainerImagePush } from './container-image.ts';

type BuildOutput = Awaited<ReturnType<typeof readBuildOutput>>;
type BuildOutputExports = NonNullable<ParsedBuildOutputWorkerConfig['exports']>;
type BuildOutputContainer = BuildOutput['containers'][number]['config'];
type SecretBinding = { name: string; type: 'secret_text' | 'secret_key' };
/** Upload `exports`, in the snake_case form `convertToWranglerConfig` writes. */
type UploadExports = NonNullable<ReturnType<typeof convertToWranglerConfig>['exports']>;

/** A binding as Cloudflare reports it on a version or on the Worker's current settings. */
type CloudflareBindingReply = {
  name: string;
  type: string;
  class_name?: string;
  script_name?: string;
  namespace_id?: string;
  environment?: string;
  dispatch_namespace?: string;
};

type CloudflarePlacementTarget = { region?: string; host?: string; hostname?: string };

/** A Workers API version (`/workers/workers/{worker}/versions/{id}`). */
type CloudflareWorkerVersionReply = {
  id: string;
  /**
   * Every URL that always serves this version: its version Preview URL,
   * `https://<first 8 characters of the id>-<worker>.<subdomain>.workers.dev`, when Preview URLs
   * are on. Alias URLs are not listed.
   */
  urls: Array<string>;
  bindings?: Array<CloudflareBindingReply>;
  /**
   * The beta endpoint has replied `placement: {}` after dropping a target
   * (terraform-provider-cloudflare#7273), and now replies with the target alone, such as
   * `{ region }`. A `target` list is read as well.
   */
  placement?: CloudflarePlacementTarget & { target?: Array<CloudflarePlacementTarget> };
};

/** A scripts API version, whose `resources` carry the Container metadata. */
type CloudflareScriptVersionReply = {
  id: string;
  resources: {
    bindings: Array<CloudflareBindingReply>;
    script_runtime?: {
      containers?: Array<{ name: string; class_name: string; images?: Record<string, string> }>;
    };
  };
};

type CloudflareWorkflowReply = { name: string; script_name?: string; class_name?: string };

/** The Container application settings Void writes and compares. */
type ContainerConfiguration = {
  experimental_flags?: Array<string>;
  wrangler_ssh?: { enabled: boolean; port?: number };
  authorized_keys?: Array<{ name: string; public_key: string }>;
};

type CloudflareContainerApplicationReply = {
  id: string;
  name: string;
  scheduling_policy: string;
  durable_objects?: { namespace_id?: string };
  configuration?: ContainerConfiguration;
  observability?: { logs?: { enabled?: boolean } };
};

const VERSION_ID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
/** Cloudflare refused an `inherit` binding whose source has no such binding. */
const INVALID_INHERIT_BINDING = 10_057;

/** Pushes local container images to the account registry. Tests inject one; deploys use Docker. */
export type CloudflareContainerImages = Readonly<{
  /** The registry host: `registry.cloudflare.com`, or the region's or environment's. */
  registry: string;
  /** Push a local image; resolves to the pushed image by digest. `signal` stops the push. */
  push(localReference: string, target: ContainerImagePush, signal?: AbortSignal): Promise<string>;
}>;

/** Worker binding types whose value comes from a secret rather than the build output. */
export function isSecretBindingType(type: unknown): boolean {
  return type === 'secret' || type === 'inherit' || type === 'unsafe:inherit';
}

/** Existing-Worker handoffs retain their separate link and binding checks. */
export function createActiveSecretPinner(options: {
  output: CfBuildOutput | null;
  handoffPending: boolean;
  requiredNames: ReadonlyArray<string>;
  explicitNames?: ReadonlyArray<string>;
}): CloudflareVersionActivationOptions['pinActiveSecrets'] {
  const { output } = options;
  if (!output || options.handoffPending) {
    return undefined;
  }
  return (activeVersionId, bindings) =>
    pinActiveWorkerSecrets({
      output,
      activeVersionId,
      bindings,
      requiredNames: options.requiredNames,
      explicitNames: options.explicitNames,
    });
}

/** Record the live secret source for the upload, which then inherits secrets from that version. */
export async function pinActiveWorkerSecrets(options: {
  output: CfBuildOutput;
  activeVersionId: string;
  bindings: ReadonlyArray<SecretBinding>;
  requiredNames: ReadonlyArray<string>;
  explicitNames?: ReadonlyArray<string>;
}): Promise<boolean> {
  const { activeVersionId, bindings, requiredNames, explicitNames = [] } = options;
  if (!VERSION_ID.test(activeVersionId)) {
    return false;
  }
  const secretNames = new Set(bindings.map((binding) => binding.name));
  const explicit = new Set(explicitNames);
  if (
    bindings.some((binding) => !safePositional(binding.name)) ||
    secretNames.size !== bindings.length
  ) {
    return false;
  }
  if (requiredNames.some((name) => !secretNames.has(name) && !explicit.has(name))) {
    return false;
  }
  let env: ParsedBuildOutputWorkerConfig['env'];
  try {
    env = (await readBuildOutput(options.output.directory)).workers.default.config.env;
  } catch {
    return false;
  }
  const declared = env ?? {};
  for (const [name, binding] of Object.entries(declared)) {
    if (isSecretBindingType(binding.type) && !secretNames.has(name) && !explicit.has(name)) {
      return false;
    }
  }
  for (const { name } of bindings) {
    const current = declared[name];
    if (!explicit.has(name) && current !== undefined && !isSecretBindingType(current.type)) {
      return false;
    }
  }
  options.output.activeSecrets = { versionId: activeVersionId, bindings: [...bindings] };
  return true;
}

/** The project's declared dependencies, as cf collects them. */
type PackageManifest = {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
};

/** Match cf's package collection: declared dependencies with the version installed for the build. */
async function readPackageDependencies(directory: string) {
  if (process.env.CLOUDFLARE_DEPENDENCIES_INSTRUMENTATION?.toLowerCase() === 'false') {
    return undefined;
  }
  try {
    // oxlint-disable-next-line typescript/no-unsafe-assignment -- typed once, at the parse.
    const pkg: PackageManifest = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'));
    const declared = { ...pkg.dependencies, ...pkg.devDependencies };
    const { getInstalledPackageVersion } = await import('@cloudflare/workers-utils');
    const dependencies: Array<{
      name: string;
      packageJsonVersion: string;
      installedVersion: string;
    }> = [];
    for (const [name, packageJsonVersion] of Object.entries(declared)) {
      if (dependencies.length >= 200) {
        break;
      }
      if (/^(workspace|catalog|file|link):/.test(packageJsonVersion)) {
        continue;
      }
      const installedVersion = getInstalledPackageVersion(name, directory);
      if (installedVersion) {
        dependencies.push({ name, packageJsonVersion, installedVersion });
      }
    }
    return dependencies.length ? dependencies : undefined;
  } catch {
    // As in cf, missing or unreadable package context must not reject an upload.
    return undefined;
  }
}

/**
 * The `exports` cf uploads for the same Build Output. cf converts them with
 * `@cloudflare/config`'s `convertToWranglerConfig` and sends Worker entrypoints, then Durable
 * Objects, then Workflows. Cloudflare stages a version at 0% only when its exports are identical
 * to the live version's, and that version may have been uploaded by cf.
 */
export function exportsFromOutput(
  exports: BuildOutputExports | undefined,
  bindings: ReadonlyArray<CloudflareWorkerBinding>,
): UploadExports | undefined {
  if (exports === undefined) {
    return undefined;
  }
  const workflows = new Map<string, string>();
  for (const [name, value] of Object.entries(exports)) {
    if (value.type !== 'workflow') {
      continue;
    }
    if (workflows.has(value.name)) {
      throw new Error(`Cloudflare Workflow ${value.name} has multiple local exports.`);
    }
    workflows.set(value.name, name);
  }
  for (const binding of bindings) {
    if (binding.type !== 'workflow') {
      continue;
    }
    const localExport = workflows.get(binding.workflow_name);
    if (
      localExport !== undefined &&
      (binding.script_name !== undefined || binding.class_name !== localExport)
    ) {
      throw new Error(
        `Cloudflare Workflow binding ${binding.name} conflicts with its local export.`,
      );
    }
  }
  // The converter reads only `worker.exports` for this field; the name and date are unused.
  const converted =
    convertToWranglerConfig({
      worker: { name: 'exports', compatibilityDate: '2025-01-01', exports },
      containers: [],
    }).exports ?? {};
  const result: UploadExports = {};
  for (const type of ['worker', 'durable-object', 'workflow']) {
    for (const [name, entry] of Object.entries(converted)) {
      if (entry.type === type) {
        result[name] = entry;
      }
    }
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

/** A Workflow name is account-wide: refuse to take one over from another Worker. */
async function preflightWorkflowExports(
  api: CloudflareApi,
  accountId: string,
  workerName: string,
  exports: UploadExports | undefined,
): Promise<void> {
  for (const entry of Object.values(exports ?? {})) {
    if (entry.type !== 'workflow') {
      continue;
    }
    let workflow: CloudflareWorkflowReply;
    try {
      workflow = await api.request<CloudflareWorkflowReply>(
        'GET',
        apiPath`/accounts/${accountId}/workflows/${entry.name}`,
      );
    } catch (cause) {
      if (cause instanceof CloudflareApiError && cause.codes.includes(10_200)) {
        continue;
      }
      throw cause;
    }
    if (
      workflow.name !== entry.name ||
      workflow.script_name !== workerName ||
      !workflow.class_name
    ) {
      throw new Error(`Cloudflare Workflow ${entry.name} is not owned by this Worker.`);
    }
  }
}

type AssetConfig = NonNullable<NonNullable<CloudflareWorkerScript['assets']>['config']>;

function assetConfigFromOutput(
  assets: ParsedBuildOutputWorkerConfig['assets'],
): AssetConfig | undefined {
  if (assets === undefined) {
    return undefined;
  }
  return {
    ...(assets.basePath === undefined ? {} : { base_path: assets.basePath }),
    ...(assets.htmlHandling === undefined ? {} : { html_handling: assets.htmlHandling }),
    ...(assets.notFoundHandling === undefined
      ? {}
      : { not_found_handling: assets.notFoundHandling }),
    ...(assets.runWorkerFirst === undefined ? {} : { run_worker_first: assets.runWorkerFirst }),
  };
}

type PlacementTarget = { kind: 'region' | 'host' | 'hostname'; value: string };

/** The region, host or hostname of a targeted placement. */
function placementTarget(
  placement: ParsedBuildOutputWorkerConfig['placement'],
): PlacementTarget | undefined {
  if (placement === undefined) {
    return undefined;
  }
  if ('region' in placement) {
    return { kind: 'region', value: placement.region };
  }
  if ('host' in placement) {
    return { kind: 'host', value: placement.host };
  }
  if ('hostname' in placement) {
    return { kind: 'hostname', value: placement.hostname };
  }
  return undefined;
}

/** The API placement, in the shape cf's own uploads send. */
function placementFromOutput(
  placement: ParsedBuildOutputWorkerConfig['placement'],
): CloudflareWorkerPlacement | undefined {
  if (!placement) {
    return undefined;
  }
  const hint = 'hint' in placement ? placement.hint : undefined;
  if (hint || placement.mode === 'smart') {
    return { mode: 'smart', ...(hint ? { hint } : {}) };
  }
  const target = placementTarget(placement);
  return target ? { mode: 'targeted', [target.kind]: target.value } : undefined;
}

/** Whether the upload reply still names the requested target. */
function keepsPlacementTarget(
  placement: CloudflareWorkerVersionReply['placement'],
  target: PlacementTarget,
): boolean {
  if (!placement) {
    return false;
  }
  const targets = placement.target ?? [placement];
  return targets.length === 1 && targets[0][target.kind] === target.value;
}

type ContainerPlan = {
  name: string;
  className: string;
  images: NonNullable<Extract<BuildOutputContainer, { images?: unknown }>['images']>;
  settings: {
    configuration?: ContainerConfiguration;
    observability?: { logs: { enabled: boolean } };
  };
};

/** Durable Object namespace bindings that point at this Worker's own class. */
function localNamespaceBindings(
  bindings: ReadonlyArray<CloudflareBindingReply>,
  className: string,
  workerName: string,
): Array<CloudflareBindingReply> {
  const matches: Array<CloudflareBindingReply> = [];
  for (const binding of bindings) {
    if (
      binding.type === 'durable_object_namespace' &&
      binding.class_name === className &&
      (binding.script_name === undefined || binding.script_name === workerName) &&
      binding.environment === undefined &&
      binding.dispatch_namespace === undefined
    ) {
      matches.push(binding);
    }
  }
  return matches;
}

function assertContainerApplicationIdentity(
  application: CloudflareContainerApplicationReply,
  plan: ContainerPlan,
  namespace: string,
): void {
  if (
    application.id !== namespace ||
    application.name !== plan.name ||
    application.scheduling_policy !== 'durable_object' ||
    application.durable_objects?.namespace_id !== namespace
  ) {
    throw new Error(
      `Cloudflare Container ${plan.name} application identity does not match the uploaded namespace.`,
    );
  }
}

function compareFlagValues(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function assertContainerApplicationSettings(
  application: CloudflareContainerApplicationReply,
  plan: ContainerPlan,
): void {
  const desired = plan.settings.configuration ?? {};
  const current = application.configuration ?? {};
  // The provider may omit disabled/default settings or add unrelated configuration fields.
  // Compare only authored fields; an explicit empty key list still rejects existing keys.
  const ssh = desired.wrangler_ssh;
  const flags = desired.experimental_flags;
  const keys = desired.authorized_keys;
  const logs = plan.settings.observability?.logs;
  if (
    (ssh !== undefined &&
      (!isDeepStrictEqual(current.wrangler_ssh?.enabled ?? false, ssh.enabled) ||
        (ssh.enabled && ssh.port !== undefined && current.wrangler_ssh?.port !== ssh.port))) ||
    (flags !== undefined &&
      !isDeepStrictEqual(
        [...(current.experimental_flags ?? [])].sort(compareFlagValues),
        [...flags].sort(compareFlagValues),
      )) ||
    (keys !== undefined && !isDeepStrictEqual(current.authorized_keys ?? [], keys)) ||
    (logs !== undefined && (application.observability?.logs?.enabled ?? false) !== logs.enabled)
  ) {
    throw new Error(
      `Cloudflare Container ${plan.name} settings differ from the live application. Version-aware deployment cannot safely change these shared settings. Keep the existing Container settings in your configuration, or update this Container explicitly in the Cloudflare dashboard before retrying.`,
    );
  }
}

function containerApplicationPath(accountId: string, namespace: string): string {
  return apiPath`/accounts/${accountId}/containers/applications/${namespace}`;
}

async function preflightContainerApplications(
  api: CloudflareApi,
  accountId: string,
  plans: ReadonlyArray<ContainerPlan>,
  liveBindings: ReadonlyArray<CloudflareBindingReply>,
  workerName: string,
): Promise<void> {
  for (const plan of plans) {
    const namespaces = new Set<string>();
    for (const binding of localNamespaceBindings(liveBindings, plan.className, workerName)) {
      if (binding.namespace_id !== undefined) {
        namespaces.add(binding.namespace_id);
      }
    }
    if (namespaces.size > 1) {
      throw new Error(`Cloudflare Container ${plan.name} active namespace was ambiguous.`);
    }
    const [namespace] = namespaces;
    if (namespace === undefined) {
      if (Object.keys(plan.images).length === 0) {
        throw new Error(
          `Cloudflare Container ${plan.name} has no images and no verified existing namespace application.`,
        );
      }
      continue;
    }
    if (!/^[a-f0-9]{32}$/.test(namespace)) {
      throw new Error('The active Container namespace ID was invalid.');
    }
    try {
      const application = await api.request<CloudflareContainerApplicationReply>(
        'GET',
        containerApplicationPath(accountId, namespace),
      );
      assertContainerApplicationIdentity(application, plan, namespace);
      assertContainerApplicationSettings(application, plan);
    } catch (cause) {
      if (
        !(cause instanceof CloudflareApiError) ||
        cause.status !== 404 ||
        Object.keys(plan.images).length === 0
      ) {
        throw cause;
      }
    }
  }
}

/**
 * The Container application `configuration` a container's `unsafe` settings carry. The Build
 * Output schema leaves `unsafe` open, so only `configuration.experimental_flags` is accepted.
 */
function unsafeContainerConfiguration(container: BuildOutputContainer): ContainerConfiguration {
  const { configuration: raw, ...other } = container.unsafe ?? {};
  // Copy the open record's own fields; anything but experimental flags is refused below.
  const configuration: ContainerConfiguration = Object.assign({}, raw);
  if (
    Object.keys(other).length > 0 ||
    Object.keys(configuration).some((key) => key !== 'experimental_flags')
  ) {
    throw new Error(`Cloudflare Container ${container.name} has an unsupported setting.`);
  }
  return configuration;
}

function containerPlansFromOutput(
  containers: BuildOutput['containers'],
  exports: BuildOutputExports | undefined,
  /** Known and `unsafe:` bindings: cf writes a local Durable Object binding as an unsafe one. */
  bindings: ReadonlyArray<Readonly<Record<string, unknown>>>,
): Array<ContainerPlan> {
  const plans: Array<ContainerPlan> = [];
  for (const { config } of containers) {
    if (config.schedulingPolicy !== 'durable-object') {
      throw new Error('Scheduler-managed Cloudflare Containers cannot be uploaded.');
    }
    const classes: Array<[string, BuildOutputExports[string]]> = [];
    for (const entry of Object.entries(exports ?? {})) {
      if ('container' in entry[1] && entry[1].container === config.name) {
        classes.push(entry);
      }
    }
    if (classes.length !== 1) {
      throw new Error(`Cloudflare Container ${config.name} needs exactly one local SQLite export.`);
    }
    const [className, declaration] = classes[0];
    const hasLocalBinding = bindings.some(
      (binding) =>
        binding.type === 'durable_object_namespace' &&
        binding.class_name === className &&
        binding.script_name === undefined,
    );
    if (!('storage' in declaration) || declaration.storage !== 'sqlite' || !hasLocalBinding) {
      throw new Error(
        `Cloudflare Container ${config.name} needs a local SQLite Durable Object binding.`,
      );
    }
    const unsafe = unsafeContainerConfiguration(config);
    const configuration: ContainerConfiguration = {
      ...unsafe,
      ...(config.ssh ? { wrangler_ssh: config.ssh } : {}),
      ...(config.authorizedKeys
        ? {
            authorized_keys: config.authorizedKeys.map(({ name, publicKey }) => ({
              name,
              public_key: publicKey,
            })),
          }
        : {}),
    };
    plans.push({
      name: config.name,
      className,
      images: config.images ?? {},
      settings: {
        ...(Object.keys(configuration).length > 0 ? { configuration } : {}),
        ...(config.observability
          ? {
              observability: {
                logs: {
                  enabled:
                    config.observability.enabled === true ||
                    config.observability.logs?.enabled === true,
                },
              },
            }
          : {}),
      },
    });
  }
  for (const [name, entry] of Object.entries(exports ?? {})) {
    if (
      'container' in entry &&
      entry.container !== undefined &&
      !plans.some((plan) => plan.name === entry.container && plan.className === name)
    ) {
      throw new Error(
        `Cloudflare export ${name} references a Container outside the verified output.`,
      );
    }
  }
  return plans;
}

/**
 * Push a local image to this account's registry with `docker push`, as `wrangler containers push`
 * does: fresh 15-minute credentials, given to `docker login` on stdin. Returns the image by digest.
 */
async function pushLocalContainerImage(
  api: CloudflareApi,
  accountId: string,
  reference: string,
  images: CloudflareContainerImages,
  signal: AbortSignal | undefined,
): Promise<string> {
  const name = reference.slice(reference.lastIndexOf('/') + 1);
  const colon = name.lastIndexOf(':');
  const credentials = await readCloudflareRegistryCredentials(api, accountId, {
    registry: images.registry,
    ...(signal ? { signal } : {}),
  });
  return await images.push(
    reference,
    {
      registry: images.registry,
      repository: `${accountId}/${colon === -1 ? name : name.slice(0, colon)}`,
      tag: colon === -1 ? 'latest' : name.slice(colon + 1),
      ...credentials,
    },
    signal,
  );
}

async function prepareContainerMetadata(
  api: CloudflareApi,
  accountId: string,
  plans: ReadonlyArray<ContainerPlan>,
  images: CloudflareContainerImages,
  signal: AbortSignal | undefined,
): Promise<Array<CloudflareWorkerContainer>> {
  const deadline = Date.now() + 15 * 60_000;
  const prepared = new Map<string, string>();
  const result: Array<CloudflareWorkerContainer> = [];
  for (const plan of plans) {
    const references: Record<string, string> = {};
    for (const [name, source] of Object.entries(plan.images)) {
      const local = 'localReference' in source;
      const reference = local ? source.localReference : source.reference;
      let image = prepared.get(reference);
      if (!image) {
        image = local
          ? await pushLocalContainerImage(api, accountId, reference, images, signal)
          : reference;
        await prepareContainerImage(api, accountId, image, { deadline });
        prepared.set(reference, image);
      }
      references[name] = image;
    }
    result.push({
      name: plan.name,
      class_name: plan.className,
      ...(Object.keys(references).length ? { images: references } : {}),
    });
  }
  return result;
}

async function ensureContainerApplications(options: {
  api: CloudflareApi;
  accountId: string;
  plans: ReadonlyArray<ContainerPlan>;
  containers: ReadonlyArray<CloudflareWorkerContainer>;
  workerName: string;
  versionId: string;
}): Promise<void> {
  const { api, accountId, workerName, versionId } = options;
  if (options.plans.length === 0) {
    return;
  }
  // Cloudflare may not list a new version's Containers at once.
  using wait = deadline(60_000);
  let version: CloudflareScriptVersionReply;
  for (;;) {
    try {
      version = await api.request<CloudflareScriptVersionReply>(
        'GET',
        apiPath`/accounts/${accountId}/workers/scripts/${workerName}/versions/${versionId}`,
      );
      break;
    } catch (cause) {
      if (
        !(cause instanceof CloudflareApiError) ||
        !cause.codes.includes(100_146) ||
        wait.aborted
      ) {
        throw cause;
      }
      // Ends early at the deadline, so the last try runs right at it.
      await sleep(2000, wait).catch(() => {});
    }
  }
  if (version.id !== versionId) {
    throw new Error('The uploaded Container namespace could not be verified.');
  }
  const metadata = version.resources.script_runtime?.containers ?? [];
  if (
    metadata.length !== options.containers.length ||
    options.containers.some((expected) => {
      const matching = metadata.filter(
        (entry) => entry.name === expected.name && entry.class_name === expected.class_name,
      );
      return (
        matching.length !== 1 || !isDeepStrictEqual(matching[0].images ?? {}, expected.images ?? {})
      );
    })
  ) {
    throw new Error(
      'The uploaded Worker version did not retain the verified Container image metadata.',
    );
  }
  for (const plan of options.plans) {
    const matches = localNamespaceBindings(version.resources.bindings, plan.className, workerName);
    const namespaces = new Set(matches.map((binding) => binding.namespace_id));
    const [namespace] = namespaces;
    if (matches.length === 0 || namespaces.size !== 1 || namespace === undefined) {
      throw new Error(
        `Cloudflare Container ${plan.name} has no unambiguous uploaded local namespace.`,
      );
    }
    if (!/^[a-f0-9]{32}$/.test(namespace)) {
      throw new Error('The uploaded Container namespace ID was invalid.');
    }
    const path = containerApplicationPath(accountId, namespace);
    let application: CloudflareContainerApplicationReply;
    try {
      application = await api.request<CloudflareContainerApplicationReply>('GET', path);
    } catch (cause) {
      if (!(cause instanceof CloudflareApiError) || cause.status !== 404) {
        throw cause;
      }
      application = await api.request<CloudflareContainerApplicationReply>(
        'POST',
        apiPath`/accounts/${accountId}/containers/applications`,
        {
          json: {
            name: plan.name,
            scheduling_policy: 'durable_object',
            durable_objects: { namespace_id: namespace },
            ...plan.settings,
          },
        },
      );
    }
    assertContainerApplicationIdentity(application, plan, namespace);
    // A candidate upload must not change settings shared with the live version. Traffic-only
    // activation cannot publish or roll back these settings, so reject differences instead.
    assertContainerApplicationSettings(application, plan);
    const confirmed = await api.request<CloudflareContainerApplicationReply>('GET', path);
    assertContainerApplicationIdentity(confirmed, plan, namespace);
    assertContainerApplicationSettings(confirmed, plan);
  }
}

/**
 * The asset directory's `_headers` and, for a framework's build, `_redirects`, which the upload
 * sends as Worker modules rather than as assets. `.assetsignore` can still leave either out.
 */
function readAssetRuleFiles(output: CfBuildOutput): Array<{ name: string; content: string }> {
  if (!output.assetsDirectory) {
    return [];
  }
  const directory = getWorkerAssetsDir(output.directory);
  const ignored = cloudflareAssetIgnore(directory, { keepRoutingFiles: true });
  const files: Array<{ name: string; content: string }> = [];
  for (const name of ['_headers', '_redirects']) {
    if (ignored.ignores(name) || (name === '_redirects' && !output.forwardAssetRedirects)) {
      continue;
    }
    const content = readAssetRuleFile(join(directory, name));
    if (content !== undefined) {
      files.push({ name, content });
    }
  }
  return files;
}

function readAssetRuleFile(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch (cause) {
    if (cause instanceof Error && 'code' in cause && cause.code === 'ENOENT') {
      return undefined;
    }
    throw cause;
  }
}

/** Upload the Build Output's assets and return the completion token, or undefined for none. */
export async function uploadBuildOutputAssets(
  api: CloudflareApi,
  accountId: string,
  output: CfBuildOutput,
  workerName: string,
): Promise<string | undefined> {
  if (!output.assetsDirectory) {
    return undefined;
  }
  const directory = getWorkerAssetsDir(output.directory);
  const manifest: Record<string, { hash: string; size: number }> = {};
  const paths = new Map<string, string>();
  for (const path of workerAssetFiles(directory)) {
    const relativeName = toSlash(relative(directory, path));
    const bytes = readFileSync(path);
    const hash = cloudflareAssetHash(bytes, extname(path), createHasher);
    manifest[`/${relativeName}`] = { hash, size: bytes.byteLength };
    paths.set(hash, path);
  }
  const verified: CloudflareAssetManifest = manifest;
  return await uploadCloudflareAssets(api, accountId, {
    target: { scriptName: workerName },
    manifest: verified,
    verify: createHasher,
    async readAsset(hash) {
      const path = paths.get(hash);
      if (path === undefined) {
        throw new Error('Cloudflare requested an asset outside the verified Worker output.');
      }
      const bytes = readFileSync(path);
      return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength).slice();
    },
    contentType: (path) => mime.getType(path) ?? CLOUDFLARE_UNKNOWN_ASSET_TYPE,
  });
}

type WorkerSettingTarget =
  /** Sent in the version upload. */
  | 'version'
  /** Published from the version's trigger snapshot after traffic moves. */
  | 'worker-setting'
  /** Configures local development only. */
  | 'local-only'
  /** No API publishes it after a version upload, so the upload is refused. */
  | 'unsupported';

/**
 * Where each Build Output Worker setting goes. This is exhaustive over `@cloudflare/config`'s
 * Worker schema, so a new setting fails type checking when the pinned dependency is updated
 * instead of being dropped silently.
 */
const workerSettingTargets: Record<keyof ParsedBuildOutputWorkerConfig, WorkerSettingTarget> = {
  name: 'version',
  compatibilityDate: 'version',
  compatibilityFlags: 'version',
  assets: 'version',
  cache: 'version',
  env: 'version',
  exports: 'version',
  limits: 'version',
  manifest: 'version',
  placement: 'version',
  unsafe: 'version',
  domains: 'worker-setting',
  logpush: 'worker-setting',
  observability: 'worker-setting',
  previewUrls: 'worker-setting',
  tailConsumers: 'worker-setting',
  triggers: 'worker-setting',
  workersDev: 'worker-setting',
  access: 'local-only',
  // Streaming tail consumers and image URL transformations.
  experimental: 'unsupported',
  images: 'unsupported',
};

/** The Worker config, modules, bindings and exports a Build Output uploads, read and checked once. */
export type CloudflareBuildOutputWorker = Readonly<{
  config: ParsedBuildOutputWorkerConfig;
  mainModule: string;
  /** Built for a Preview, which only a Preview deployment takes. */
  isPreview: boolean;
  containers: BuildOutput['containers'];
  modules: ReadonlyArray<CloudflareWorkerModule>;
  /** Every binding except secrets, whose values come from the caller. */
  bindings: ReadonlyArray<CloudflareWorkerBinding>;
  unsafeBindings: ReadonlyArray<CloudflareUnsafeWorkerBinding>;
  /** Names the Build Output declares as secrets, without values. */
  secretNames: ReadonlyArray<string>;
  /** Binding types the upload keeps from the source version when it omits them. */
  keepBindings: ReadonlySet<string>;
  exports: UploadExports | undefined;
  placement: CloudflareWorkerPlacement | undefined;
  assetConfig: AssetConfig | undefined;
}>;

/**
 * The binding types a version keeps from the one before: `unsafe.metadata.keep_bindings` when the
 * config writes it, otherwise secrets, as cf's uploads did. A written list replaces that default,
 * so an empty one keeps only the secrets the config declares. The only other metadata Void accepts
 * is `keep_assets`, which a migrated `keep_assets = true` writes. Cloudflare lets an uploaded
 * asset set take precedence over it, and the version API has no other way to keep assets, so it
 * is accepted only next to an asset upload.
 */
function keepBindingsFromOutput(
  unsafe: ParsedBuildOutputWorkerConfig['unsafe'],
  uploadsAssets: boolean,
): Set<string> {
  const { metadata, ...other } = unsafe ?? {};
  const { keep_bindings: keep, keep_assets: keepAssets, ...rest } = metadata ?? {};
  if (
    Object.keys(other).length > 0 ||
    Object.keys(rest).length > 0 ||
    (keepAssets !== undefined && keepAssets !== true) ||
    (keep !== undefined && !(Array.isArray(keep) && keep.every((type) => typeof type === 'string')))
  ) {
    throw new Error('Cloudflare Worker upload metadata has an unsupported setting.');
  }
  if (keepAssets === true && !uploadsAssets) {
    throw new Error(
      'Cloudflare Worker setting keep_assets needs an assets directory: Void uploads assets with every version and cannot keep the current ones without it.',
    );
  }
  return new Set<string>(keep ?? ['secret_text', 'secret_key']);
}

/** Read a Build Output's default Worker into the shared upload model. */
export async function readCloudflareBuildOutputWorker(
  output: CfBuildOutput,
  workerName: string,
): Promise<CloudflareBuildOutputWorker> {
  const built = await readBuildOutput(output.directory);
  const config = built.workers.default.config;
  if (config.name !== workerName || !config.manifest || config.manifest.type !== 'complete') {
    throw new Error('The verified Cloudflare Worker output changed before upload.');
  }
  for (const key of Object.keys(workerSettingTargets) as Array<keyof typeof workerSettingTargets>) {
    if (workerSettingTargets[key] === 'unsupported' && config[key] !== undefined) {
      throw new Error(
        `Cloudflare Worker setting ${key} cannot be uploaded: Void has no confirmed API that publishes it after a version upload.`,
      );
    }
  }
  const keepBindings = keepBindingsFromOutput(config.unsafe, output.assetsDirectory !== undefined);
  const bindings: Array<CloudflareWorkerBinding> = [];
  const unsafeBindings: Array<CloudflareUnsafeWorkerBinding> = [];
  const secretNames: Array<string> = [];
  for (const [name, binding] of Object.entries(config.env ?? {})) {
    if (isSecretBindingType(binding.type)) {
      secretNames.push(name);
    } else if (isUnsafeBuildOutputBinding(binding)) {
      unsafeBindings.push(unsafeUploadBinding(name, binding));
    } else {
      bindings.push(knownUploadBinding(name, binding, workerName));
    }
  }
  const exports = exportsFromOutput(config.exports, bindings);
  const modules: Array<CloudflareWorkerModule> = [];
  const bundle = getWorkerBundleDir(output.directory);
  for (const [name, entry] of Object.entries(config.manifest.modules)) {
    const { type } = entry;
    if (
      type === 'python' ||
      type === 'python-requirement' ||
      name.startsWith('/') ||
      name.split('/').includes('..')
    ) {
      throw new Error(`Cloudflare Worker module ${name} cannot be uploaded.`);
    }
    const bytes = readFileSync(join(bundle, name));
    modules.push({
      name,
      type,
      content: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength).slice(),
    });
  }
  for (const { name, content } of readAssetRuleFiles(output)) {
    modules.push({ name, type: 'text', content });
  }
  if (bindings.some((binding) => binding.type === 'assets') && !output.assetsDirectory) {
    throw new Error('The Cloudflare Worker has an assets binding without verified assets.');
  }
  return {
    config,
    mainModule: config.manifest.mainModule,
    isPreview: built.rootConfig.buildContext.isPreview === true,
    containers: built.containers,
    modules,
    bindings,
    unsafeBindings,
    secretNames,
    keepBindings,
    exports,
    placement: placementFromOutput(config.placement),
    assetConfig: assetConfigFromOutput(config.assets),
  };
}

/**
 * The bindings a version takes from an earlier one: the secrets, and the variables the Build
 * Output keeps. A pinned upload reads them from the live version and names it as the source;
 * otherwise they come from the Worker's latest version, as cf's `keep_bindings` uploads did.
 * Also returns that source's bindings, for the Container namespace check.
 */
async function inheritedBindings(options: {
  api: CloudflareApi;
  accountId: string;
  workerName: string;
  worker: CloudflareBuildOutputWorker;
  activeSecrets: CfBuildOutput['activeSecrets'];
  explicitSecrets: Readonly<Record<string, string>>;
  /** The upload creates the Worker, so it may not exist yet. */
  creates: boolean;
}): Promise<{
  bindings: Array<CloudflareWorkerBinding>;
  source: Array<CloudflareBindingReply>;
}> {
  const { api, accountId, workerName, worker, activeSecrets, explicitSecrets, creates } = options;
  const candidateNames = new Set<string>([
    ...worker.bindings.map((binding) => binding.name),
    ...worker.unsafeBindings.map((binding) => binding.name),
  ]);
  const bindings: Array<CloudflareWorkerBinding> = [];
  for (const [name, value] of Object.entries(explicitSecrets)) {
    if (
      activeSecrets?.bindings.some(
        (binding) => binding.name === name && binding.type !== 'secret_text',
      ) ||
      candidateNames.has(name)
    ) {
      throw new Error(`Cloudflare secret ${name} has an invalid explicit value or binding.`);
    }
    bindings.push({ name, type: 'secret_text', text: value });
  }
  const provided = new Set([...candidateNames, ...Object.keys(explicitSecrets)]);
  let source: Array<CloudflareBindingReply>;
  const versionId = activeSecrets?.versionId;
  if (activeSecrets) {
    const active = await api.request<CloudflareWorkerVersionReply>(
      'GET',
      apiPath`/accounts/${accountId}/workers/workers/${workerName}/versions/${activeSecrets.versionId}`,
    );
    if (active.id !== activeSecrets.versionId) {
      throw new Error('The active Cloudflare Worker bindings could not be verified.');
    }
    // Cloudflare omits `bindings` for a version that has none.
    source = active.bindings ?? [];
    const names = new Set(source.map((binding) => binding.name));
    if (activeSecrets.bindings.some(({ name }) => !names.has(name))) {
      throw new Error('The active Cloudflare Worker secrets changed before upload.');
    }
    for (const { name } of activeSecrets.bindings) {
      if (candidateNames.has(name)) {
        throw new Error(`Cloudflare secret ${name} conflicts with a Worker binding.`);
      }
    }
  } else {
    try {
      const settings = await api.request<{ bindings?: Array<CloudflareBindingReply> }>(
        'GET',
        apiPath`/accounts/${accountId}/workers/scripts/${workerName}/settings`,
      );
      source = settings.bindings ?? [];
    } catch (cause) {
      // A version upload to a missing Worker fails here (10007), before any asset is sent,
      // so the caller can create the Worker and deploy instead, as cf did.
      if (!creates || !(cause instanceof CloudflareApiError) || !cause.isNotFound()) {
        throw cause;
      }
      // A Worker that does not exist yet has nothing to keep.
      source = [];
    }
  }
  const inherited = new Set<string>();
  const secretSources = activeSecrets ? activeSecrets.bindings : source;
  for (const binding of secretSources) {
    if (
      (binding.type === 'secret_text' || binding.type === 'secret_key') &&
      worker.keepBindings.has(binding.type) &&
      !provided.has(binding.name)
    ) {
      inherited.add(binding.name);
    }
  }
  for (const binding of source) {
    if (
      !provided.has(binding.name) &&
      worker.keepBindings.has(binding.type) &&
      (binding.type === 'plain_text' || binding.type === 'json')
    ) {
      inherited.add(binding.name);
    }
  }
  // As cf did, a declared secret with no value inherits from the source version. Cloudflare
  // refuses the upload (10057) when that version has no such secret.
  for (const name of worker.secretNames) {
    if (!provided.has(name)) {
      inherited.add(name);
    }
  }
  for (const name of inherited) {
    bindings.push({ name, type: 'inherit', ...(versionId ? { version_id: versionId } : {}) });
  }
  return { bindings, source };
}

/**
 * cf's guidance when Cloudflare refuses a declared secret that has no value: the names it
 * refused, and how to set them. Returns undefined for any other refusal.
 */
function missingSecretsError(
  cause: unknown,
  secretNames: ReadonlyArray<string>,
): Error | undefined {
  if (!(cause instanceof CloudflareApiError) || !cause.codes.includes(INVALID_INHERIT_BINDING)) {
    return undefined;
  }
  const missing: Array<string> = [];
  for (const { message } of cause.messages) {
    const name = /inherit binding '(.+?)' is invalid/.exec(message)?.[1];
    if (name !== undefined && secretNames.includes(name)) {
      missing.push(name);
    }
  }
  if (missing.length === 0) {
    return undefined;
  }
  return new Error(
    `The following required secrets have not been set: ${missing.join(', ')}\nUse \`void secret put <NAME>\` to set each one, then deploy again.\nSee https://developers.cloudflare.com/workers/configuration/secrets/#secrets-on-deployed-workers for more information.`,
    { cause },
  );
}

/** A create-only deploy found the Worker already there, and changed nothing. */
export class CloudflareWorkerExistsError extends Error {
  constructor(workerName: string, status: number, options: ErrorOptions) {
    super(
      `Worker ${workerName} was created concurrently (HTTP ${status}); no existing Worker was changed. Re-run to inspect the collision.`,
      options,
    );
    this.name = 'CloudflareWorkerExistsError';
  }
}

/**
 * Create the Worker. An existing one is kept, unless `createOnly` says a deploy must not touch
 * it. A 409 means it exists, perhaps created concurrently.
 */
async function ensureCloudflareWorker(
  api: CloudflareApi,
  accountId: string,
  workerName: string,
  config: ParsedBuildOutputWorkerConfig,
  createOnly: boolean,
): Promise<void> {
  const routed = (config.triggers ?? []).some((trigger) => trigger.type === 'fetch');
  const workersDev = config.workersDev ?? !(routed || (config.domains?.length ?? 0) > 0);
  try {
    await api.request('POST', apiPath`/accounts/${accountId}/workers/workers`, {
      json: {
        name: workerName,
        subdomain: { enabled: workersDev, previews_enabled: config.previewUrls ?? workersDev },
      },
    });
  } catch (cause) {
    if (!(cause instanceof CloudflareApiError) || !cause.isAlreadyExists()) {
      throw cause;
    }
    if (createOnly) {
      throw new CloudflareWorkerExistsError(workerName, cause.status, { cause });
    }
  }
}

export type CloudflareWorkerVersionUpload = Readonly<{
  api: CloudflareApi;
  accountId: string;
  output: CfBuildOutput;
  workerName: string;
  message?: string;
  secretsFilePath?: string;
  /** Create the Worker if needed and deploy the version to all traffic. */
  deploy: boolean;
  /** With `deploy`, fail with CloudflareWorkerExistsError rather than touch an existing Worker. */
  createOnly?: boolean;
  containerImages: CloudflareContainerImages;
  /** Stops the upload, including a running `docker push`, such as at the operation's deadline. */
  signal?: AbortSignal;
}>;

/** Upload a version from the Build Output, and deploy it when asked. */
export async function uploadCloudflareWorkerVersion(
  upload: CloudflareWorkerVersionUpload,
): Promise<{ id: string; urls: Array<string> }> {
  const { api, accountId, output, workerName, deploy } = upload;
  const worker = await readCloudflareBuildOutputWorker(output, workerName);
  const { config } = worker;
  // Void writes this file: one JSON object of secret names to values.
  // oxlint-disable-next-line typescript/no-unsafe-assignment -- typed once, at the parse.
  const explicitSecrets: Record<string, string> = upload.secretsFilePath
    ? JSON.parse(readFileSync(upload.secretsFilePath, 'utf8'))
    : {};
  if (deploy) {
    await ensureCloudflareWorker(api, accountId, workerName, config, upload.createOnly === true);
  }
  const inherited = await inheritedBindings({
    api,
    accountId,
    workerName,
    worker,
    activeSecrets: output.activeSecrets,
    explicitSecrets,
    creates: deploy,
  });
  const bindings = [...worker.bindings, ...inherited.bindings];
  const plans = containerPlansFromOutput(worker.containers, config.exports, [
    ...worker.bindings,
    ...worker.unsafeBindings,
  ]);
  await preflightWorkflowExports(api, accountId, workerName, worker.exports);
  await preflightContainerApplications(api, accountId, plans, inherited.source, workerName);
  const containers = await prepareContainerMetadata(
    api,
    accountId,
    plans,
    upload.containerImages,
    upload.signal,
  );
  const jwt = await uploadBuildOutputAssets(api, accountId, output, workerName);
  const body = await encodeWorkerVersionBody({
    mainModule: worker.mainModule,
    modules: worker.modules,
    ...(config.compatibilityDate ? { compatibilityDate: config.compatibilityDate } : {}),
    ...(config.compatibilityFlags ? { compatibilityFlags: config.compatibilityFlags } : {}),
    bindings,
    unsafeBindings: worker.unsafeBindings,
    ...(deploy && output.codeUpdateStrategy
      ? { codeUpdateStrategy: output.codeUpdateStrategy }
      : {}),
    ...(config.limits
      ? { limits: { cpu_ms: config.limits.cpuMs, subrequests: config.limits.subrequests } }
      : {}),
    ...(worker.placement ? { placement: worker.placement } : {}),
    ...(config.cache
      ? {
          cacheOptions: {
            enabled: config.cache.enabled,
            cross_version_cache: config.cache.crossVersionCache,
          },
        }
      : {}),
    ...(worker.exports ? { exports: worker.exports } : {}),
    ...(containers.length ? { containers } : {}),
    ...(jwt
      ? { assets: { jwt, ...(worker.assetConfig ? { config: worker.assetConfig } : {}) } }
      : {}),
    annotations: { 'workers/message': upload.message ?? '' },
    ...(await packageDependencies(output.directory)),
  });
  const versionsPath = apiPath`/accounts/${accountId}/workers/workers/${workerName}/versions`;
  const post = (idempotent: boolean) =>
    api.request<CloudflareWorkerVersionReply>('POST', versionsPath, {
      ...(deploy ? { query: { deploy: true } } : {}),
      json: body,
      idempotent,
      // Match cf's schema negotiation for Workflow exports and execution settings.
      ...(Object.values(worker.exports ?? {}).some((entry) => entry.type === 'workflow')
        ? { headers: { 'Cloudflare-Workers-Script-Api-Date': '2026-11-09' } }
        : {}),
      ...(upload.signal ? { signal: upload.signal } : {}),
    });
  let uploaded: CloudflareWorkerVersionReply;
  try {
    // A gateway error may follow an applied upload. Repeating an upload at most adds an identical
    // version, so the client retries it. Repeating a publish could overwrite a deployment made
    // since, so a publish is retried only once the live deployment shows it did not land.
    uploaded = deploy
      ? await publishVersion(api, accountId, workerName, () => post(false), upload.signal)
      : await post(true);
  } catch (cause) {
    throw missingSecretsError(cause, worker.secretNames) ?? cause;
  }
  const versionId = uploaded.id;
  if (!VERSION_ID.test(versionId)) {
    throw new Error(
      'Cloudflare accepted the Worker upload but returned an invalid version identity. Read back the Worker deployment before retrying.',
    );
  }
  try {
    await ensureContainerApplications({ api, accountId, plans, containers, workerName, versionId });
  } catch {
    throw new Error(
      `Cloudflare Worker version ${versionId} was uploaded${deploy ? ' and may already be published' : ''}, but its Container applications could not be verified. Read back the Worker deployment and Container identities before retrying.`,
    );
  }
  const target = placementTarget(config.placement);
  if (target && !keepsPlacementTarget(uploaded.placement, target)) {
    throw new Error(
      `Cloudflare did not keep placement.${target.kind} "${target.value}" on Worker version ${versionId}${deploy ? ', which is already live' : ', so it was not deployed'}. Deploy again, or set cloudflare.placement to { mode: 'smart' } in void.config.ts.`,
    );
  }
  return { id: versionId, urls: uploaded.urls };
}

/** The latest deployment of a Worker, or undefined before its first. */
async function readLatestDeployment(
  api: CloudflareApi,
  accountId: string,
  workerName: string,
  signal: AbortSignal | undefined,
): Promise<{ id: string; versionId: string | undefined } | undefined> {
  type Deployments = {
    deployments?: Array<{ id?: string; versions?: Array<{ version_id?: string }> }>;
  };
  let reply: Deployments;
  try {
    reply = await api.request<Deployments>(
      'GET',
      apiPath`/accounts/${accountId}/workers/scripts/${workerName}/deployments`,
      signal ? { signal } : {},
    );
  } catch (error) {
    // A Worker created moments ago may not list deployments yet.
    if (error instanceof CloudflareApiError && error.status === 404) {
      return undefined;
    }
    throw error;
  }
  const latest = reply.deployments?.[0];
  return latest?.id ? { id: latest.id, versionId: latest.versions?.[0]?.version_id } : undefined;
}

/** A failure after which Cloudflare may or may not have applied the request. */
function isAmbiguousFailure(error: unknown): boolean {
  return (
    (error instanceof CloudflareApiError && error.status >= 500) ||
    error instanceof CloudflareApiTimeoutError ||
    // fetch rejects with a TypeError when the connection fails.
    error instanceof TypeError
  );
}

/**
 * Publish a version, retrying a gateway error, timeout or dropped connection only after the live
 * deployment shows the publish did not land. When it did, the published version is read back
 * instead of publishing it again over a deployment that may have followed.
 */
async function publishVersion(
  api: CloudflareApi,
  accountId: string,
  workerName: string,
  publish: () => Promise<CloudflareWorkerVersionReply>,
  signal: AbortSignal | undefined,
): Promise<CloudflareWorkerVersionReply> {
  const before = await readLatestDeployment(api, accountId, workerName, signal);
  return await retry(
    async (attempt) => {
      if (attempt > 0) {
        const live = await readLatestDeployment(api, accountId, workerName, signal);
        if (live && live.id !== before?.id && live.versionId) {
          return await api.request<CloudflareWorkerVersionReply>(
            'GET',
            apiPath`/accounts/${accountId}/workers/workers/${workerName}/versions/${live.versionId}`,
            signal ? { signal } : {},
          );
        }
      }
      return await publish();
    },
    { delays: [500, 1500, 3000], retryOn: isAmbiguousFailure, signal },
  );
}

async function packageDependencies(
  directory: string,
): Promise<Pick<CloudflareWorkerScript, 'packageDependencies'>> {
  const dependencies = await readPackageDependencies(directory);
  return dependencies ? { packageDependencies: dependencies } : {};
}
