/**
 * Upload a Worker version from a Cloudflare Build Output through the Workers API:
 *
 *   POST /accounts/{account}/workers/workers {name}               (a deploy's guarded create)
 *   container images: docker save → registry push → image preparation
 *   assets: upload session → buckets → completion token (BLAKE3 hashes)
 *   POST /accounts/{account}/workers/workers/{worker}/versions[?deploy=true]   (JSON, base64 modules)
 *
 * This is the only upload endpoint that accepts a version ID as the source of an inherited
 * binding, so a pinned upload keeps the live version's secrets rather than the latest upload's.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import {
  getWorkerAssetsDir,
  getWorkerBundleDir,
  getWorkerConfigPath,
  readBuildOutput,
} from '@cloudflare/build-output-utils';
import { convertToWranglerConfig } from '@cloudflare/config';
import type { ParsedCloudflareConfig, ParsedBuildOutputWorkerConfig } from '@cloudflare/config';
import type { CloudflareVersionActivationOptions } from '@void/deploy-cloudflare';
import {
  CLOUDFLARE_REGISTRY,
  CLOUDFLARE_UNKNOWN_ASSET_TYPE,
  CloudflareApiError,
  apiPath,
  cloudflareAssetHash,
  cloudflareRegistryCredentials,
  encodeWorkerVersionBody,
  prepareContainerImage,
  pushOciImage,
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
import { isRecord } from '@void/deploy-core';
import { createHasher } from 'blake3-jit';
import mime from 'mime';
import { extname, join, relative } from 'pathslash';
import { cloudflareAssetIgnore } from '../shared/cloudflare-asset-ignore.ts';
import type { CfBuildOutput } from './cf-build-output.ts';
import { safePositional } from './cf-command-values.ts';
import { record as object } from './cf-config-migrate.ts';
import {
  isUnsafeBuildOutputBinding,
  knownUploadBinding,
  unsafeUploadBinding,
} from './cloudflare-upload-bindings.ts';
import { readDockerArchive } from './docker-archive.ts';

type Json = Record<string, unknown>;
type BuildOutputBinding = NonNullable<ParsedBuildOutputWorkerConfig['env']>[string];
type SecretBinding = { name: string; type: 'secret_text' | 'secret_key' };

const VERSION_ID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

/** Reads local container images for the registry push. Tests inject one; deploys use Docker. */
export type CloudflareContainerImages = Readonly<{
  /** The `docker save` archive of a local image. */
  save(reference: string): Promise<Uint8Array<ArrayBuffer>>;
}>;

/** Worker binding types whose value comes from a secret rather than the build output. */
export function isSecretBindingType(type: unknown): boolean {
  return type === 'secret' || type === 'inherit' || type === 'unsafe:inherit';
}

function requiredString(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value) {
    throw new Error(`The Cloudflare ${label} is missing from the verified Worker output.`);
  }
  return value;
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
  let worker: unknown;
  try {
    worker = JSON.parse(readFileSync(getWorkerConfigPath(options.output.directory), 'utf8'));
  } catch {
    return false;
  }
  if (!isRecord(worker) || (worker.env !== undefined && !isRecord(worker.env))) {
    return false;
  }
  const env = isRecord(worker.env) ? worker.env : {};
  for (const [name, value] of Object.entries(env)) {
    if (
      isRecord(value) &&
      isSecretBindingType(value.type) &&
      !secretNames.has(name) &&
      !explicit.has(name)
    ) {
      return false;
    }
  }
  for (const { name } of bindings) {
    if (explicit.has(name)) {
      continue;
    }
    const current = env[name];
    if (current !== undefined && (!isRecord(current) || !isSecretBindingType(current.type))) {
      return false;
    }
  }
  options.output.activeSecrets = { versionId: activeVersionId, bindings: [...bindings] };
  return true;
}

/** Match cf's package collection: declared dependencies with the version installed for the build. */
async function readPackageDependencies(directory: string) {
  if (process.env.CLOUDFLARE_DEPENDENCIES_INSTRUMENTATION?.toLowerCase() === 'false') {
    return undefined;
  }
  try {
    const pkg = object(JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8')));
    const declared = { ...object(pkg?.dependencies), ...object(pkg?.devDependencies) };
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
      if (
        typeof packageJsonVersion !== 'string' ||
        /^(workspace|catalog|file|link):/.test(packageJsonVersion)
      ) {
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

const durableObjectStates = new Set([
  'created',
  'deleted',
  'renamed',
  'transferred',
  'expecting-transfer',
]);

/**
 * The `exports` cf uploads for the same Build Output. cf converts them with
 * `@cloudflare/config`'s `convertToWranglerConfig` and sends Worker entrypoints, then Durable
 * Objects, then Workflows. Cloudflare stages a version at 0% only when its exports are identical
 * to the live version's, and that version may have been uploaded by cf.
 */
export function exportsFromOutput(
  exports: unknown,
  bindings: ReadonlyArray<CloudflareWorkerBinding>,
): Json | undefined {
  if (exports === undefined) {
    return undefined;
  }
  const entries = object(exports);
  if (!entries) {
    throw new Error('Cloudflare Durable Object exports were not readable.');
  }
  const workflows = new Map<string, string>();
  for (const [name, raw] of Object.entries(entries)) {
    const value = object(raw);
    if (value?.type === 'workflow') {
      const workflowName = requiredString(value.name, `Workflow export ${name} name`);
      if (workflows.has(workflowName)) {
        throw new Error(`Cloudflare Workflow ${workflowName} has multiple local exports.`);
      }
      workflows.set(workflowName, name);
      continue;
    }
    if (value?.type === 'worker') {
      continue;
    }
    if (!value || value.type !== 'durable-object') {
      throw new Error(`Cloudflare export ${name} cannot be uploaded.`);
    }
    const state = value.state ?? 'created';
    if (!durableObjectStates.has(String(state))) {
      throw new Error(`Cloudflare Durable Object export ${name} has an unsupported state.`);
    }
    if (state === 'renamed' || state === 'transferred') {
      requiredString(value[state === 'renamed' ? 'renamedTo' : 'transferredTo'], name);
    } else if (state !== 'deleted') {
      if (value.storage !== 'sqlite' && value.storage !== 'legacy-kv') {
        throw new Error(`Cloudflare Durable Object export ${name} has no storage type.`);
      }
      if (value.container !== undefined) {
        requiredString(value.container, name);
      }
      if (state === 'expecting-transfer') {
        requiredString(value.transferFrom, name);
      }
    }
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
  // The converter reads only `worker.exports` for this field.
  const converted =
    object(
      // oxlint-disable-next-line quality/no-chained-type-assertions -- Only worker exports are projected here, so the unrelated required fields are omitted.
      convertToWranglerConfig({
        worker: { exports: entries },
        containers: [],
      } as unknown as ParsedCloudflareConfig).exports,
    ) ?? {};
  const result: Json = {};
  for (const type of ['worker', 'durable-object', 'workflow']) {
    for (const [name, value] of Object.entries(converted)) {
      const entry = object(value);
      if (entry?.type !== type) {
        continue;
      }
      result[name] = entry;
    }
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

/** A Workflow name is account-wide: refuse to take one over from another Worker. */
async function preflightWorkflowExports(
  api: CloudflareApi,
  accountId: string,
  workerName: string,
  exports: Json | undefined,
): Promise<void> {
  for (const raw of Object.values(exports ?? {})) {
    const entry = object(raw);
    if (entry?.type !== 'workflow') {
      continue;
    }
    const name = requiredString(entry.name, 'Workflow name');
    let workflow: Json;
    try {
      workflow = await api.request<Json>('GET', apiPath`/accounts/${accountId}/workflows/${name}`);
    } catch (cause) {
      if (cause instanceof CloudflareApiError && cause.codes.includes(10_200)) {
        continue;
      }
      throw cause;
    }
    if (
      workflow.name !== name ||
      workflow.script_name !== workerName ||
      typeof workflow.class_name !== 'string' ||
      !workflow.class_name
    ) {
      throw new Error(`Cloudflare Workflow ${name} is not owned by this Worker.`);
    }
  }
}

type AssetConfig = NonNullable<NonNullable<CloudflareWorkerScript['assets']>['config']>;

function optional(key: string, field: unknown): Partial<AssetConfig> {
  return field === undefined ? {} : { [key]: field };
}

function assetConfigFromOutput(value: unknown): AssetConfig | undefined {
  if (value === undefined) {
    return undefined;
  }
  const config = object(value);
  if (!config) {
    throw new Error('Cloudflare asset configuration was not readable.');
  }
  const supported = new Set(['basePath', 'htmlHandling', 'notFoundHandling', 'runWorkerFirst']);
  if (Object.keys(config).some((key) => !supported.has(key))) {
    throw new Error('Cloudflare asset configuration has an unsupported setting.');
  }
  return {
    ...optional('base_path', config.basePath),
    ...optional('html_handling', config.htmlHandling),
    ...optional('not_found_handling', config.notFoundHandling),
    ...optional('run_worker_first', config.runWorkerFirst),
  };
}

type PlacementTarget = { kind: 'region' | 'host' | 'hostname'; value: string };

/** The region, host or hostname of a targeted placement. */
function placementTarget(
  placement: ParsedBuildOutputWorkerConfig['placement'],
): PlacementTarget | undefined {
  const fields = object(placement);
  for (const kind of ['region', 'host', 'hostname'] as const) {
    const value = fields?.[kind];
    if (typeof value === 'string' && value) {
      return { kind, value };
    }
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

/**
 * Whether the upload reply still names the requested target. The Workers beta version
 * endpoint has replied `placement: {}` after dropping one (terraform-provider-cloudflare#7273).
 * It now replies with the target alone, e.g. `{ region }`.
 */
function keepsPlacementTarget(placement: unknown, target: PlacementTarget): boolean {
  const reply = object(placement);
  if (!reply) {
    return false;
  }
  const targets = reply.target === undefined ? [reply] : reply.target;
  return (
    Array.isArray(targets) &&
    targets.length === 1 &&
    object(targets[0])?.[target.kind] === target.value
  );
}

type ContainerPlan = { name: string; className: string; images: Json; settings: Json };

/** Durable Object namespace bindings that point at this Worker's own class. */
function localNamespaceBindings(
  bindings: ReadonlyArray<unknown>,
  className: string,
  workerName: string,
): Array<Json> {
  const matches: Array<Json> = [];
  for (const item of bindings) {
    const binding = object(item);
    if (
      binding?.type === 'durable_object_namespace' &&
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
  application: Json,
  plan: ContainerPlan,
  namespace: string,
): void {
  if (
    application.id !== namespace ||
    application.name !== plan.name ||
    application.scheduling_policy !== 'durable_object' ||
    object(application.durable_objects)?.namespace_id !== namespace
  ) {
    throw new Error(
      `Cloudflare Container ${plan.name} application identity does not match the uploaded namespace.`,
    );
  }
}

function compareFlagValues(left: unknown, right: unknown): number {
  const a = String(left);
  const b = String(right);
  return a < b ? -1 : a > b ? 1 : 0;
}

function assertContainerApplicationSettings(application: Json, plan: ContainerPlan): void {
  const desired = object(plan.settings.configuration) ?? {};
  const current = object(application.configuration) ?? {};
  const changedConfiguration = Object.entries(desired).some(([key, value]) => {
    if (key === 'wrangler_ssh') {
      const ssh = object(current.wrangler_ssh) ?? {};
      const expected = object(value) ?? {};
      return (
        !isDeepStrictEqual(ssh.enabled ?? false, expected.enabled) ||
        (expected.enabled === true &&
          expected.port !== undefined &&
          !isDeepStrictEqual(ssh.port, expected.port))
      );
    }
    if (key === 'experimental_flags' && Array.isArray(value)) {
      const flags: unknown = current.experimental_flags ?? [];
      if (!Array.isArray(flags)) {
        return true;
      }
      const currentFlags: Array<unknown> = flags;
      const desiredFlags: Array<unknown> = value;
      return !isDeepStrictEqual(
        [...currentFlags].sort(compareFlagValues),
        [...desiredFlags].sort(compareFlagValues),
      );
    }
    return !isDeepStrictEqual(current[key] ?? [], value);
  });
  // The provider may omit disabled/default settings or add unrelated configuration fields.
  // Compare only authored fields; an explicit empty key list still rejects existing keys.
  const logs = object(object(plan.settings.observability)?.logs);
  const currentLogs = object(object(application.observability)?.logs);
  if (
    changedConfiguration ||
    (logs !== null && !isDeepStrictEqual(currentLogs?.enabled ?? false, logs.enabled))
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
  liveBindings: ReadonlyArray<unknown>,
  workerName: string,
): Promise<void> {
  for (const plan of plans) {
    const namespaces = new Set<unknown>();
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
    if (typeof namespace !== 'string' || !/^[a-f0-9]{32}$/.test(namespace)) {
      throw new Error('The active Container namespace ID was invalid.');
    }
    try {
      const application = await api.request<Json>(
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

function containerPlansFromOutput(
  containers: Awaited<ReturnType<typeof readBuildOutput>>['containers'],
  exports: Json | undefined,
  /** Known and `unsafe:` bindings: cf writes a local Durable Object binding as an unsafe one. */
  bindings: ReadonlyArray<Readonly<Record<string, unknown>>>,
): Array<ContainerPlan> {
  const plans: Array<ContainerPlan> = [];
  for (const { config } of containers) {
    if (config.schedulingPolicy !== 'durable-object') {
      throw new Error('Scheduler-managed Cloudflare Containers cannot be uploaded.');
    }
    const classes: Array<[string, unknown]> = [];
    for (const entry of Object.entries(exports ?? {})) {
      if (object(entry[1])?.container === config.name) {
        classes.push(entry);
      }
    }
    if (classes.length !== 1) {
      throw new Error(`Cloudflare Container ${config.name} needs exactly one local SQLite export.`);
    }
    const [className, raw] = classes[0];
    const declaration = object(raw);
    const hasLocalBinding = bindings.some(
      (binding) =>
        binding.type === 'durable_object_namespace' &&
        binding.class_name === className &&
        binding.script_name === undefined,
    );
    if (declaration?.storage !== 'sqlite' || !hasLocalBinding) {
      throw new Error(
        `Cloudflare Container ${config.name} needs a local SQLite Durable Object binding.`,
      );
    }
    const unsafe = object(config.unsafe);
    const configuration = object(unsafe?.configuration);
    if (
      (unsafe && Object.keys(unsafe).some((key) => key !== 'configuration')) ||
      (configuration && Object.keys(configuration).some((key) => key !== 'experimental_flags'))
    ) {
      throw new Error(`Cloudflare Container ${config.name} has an unsupported setting.`);
    }
    const settings = {
      ...(configuration || config.ssh || config.authorizedKeys
        ? {
            configuration: {
              ...configuration,
              ...(config.ssh ? { wrangler_ssh: config.ssh } : {}),
              ...(config.authorizedKeys
                ? {
                    authorized_keys: config.authorizedKeys.map(({ name, publicKey }) => ({
                      name,
                      public_key: publicKey,
                    })),
                  }
                : {}),
            },
          }
        : {}),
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
    } satisfies Json;
    plans.push({ name: config.name, className, images: config.images ?? {}, settings });
  }
  for (const [name, raw] of Object.entries(exports ?? {})) {
    const container = object(raw)?.container;
    if (
      container !== undefined &&
      !plans.some((plan) => plan.name === container && plan.className === name)
    ) {
      throw new Error(
        `Cloudflare export ${name} references a Container outside the verified output.`,
      );
    }
  }
  return plans;
}

/**
 * Push a local image to this account's registry: `docker save`, then the OCI push, so no
 * `docker login` or `docker push` runs. Returns the image by digest.
 */
async function pushLocalContainerImage(
  api: CloudflareApi,
  accountId: string,
  reference: string,
  images: CloudflareContainerImages,
): Promise<string> {
  const image = readDockerArchive(await images.save(reference));
  const name = reference.slice(reference.lastIndexOf('/') + 1);
  const colon = name.lastIndexOf(':');
  const repository = `${accountId}/${colon === -1 ? name : name.slice(0, colon)}`;
  const digest = await pushOciImage({
    target: {
      repository,
      authorization: await cloudflareRegistryCredentials(api, accountId),
    },
    manifest: image.manifest,
    blobs: [image.config, ...image.layers],
    ...(colon === -1 ? {} : { reference: name.slice(colon + 1) }),
  });
  return `${CLOUDFLARE_REGISTRY}/${repository}@${digest}`;
}

async function prepareContainerMetadata(
  api: CloudflareApi,
  accountId: string,
  plans: ReadonlyArray<ContainerPlan>,
  images: CloudflareContainerImages,
): Promise<Array<CloudflareWorkerContainer>> {
  const deadline = Date.now() + 15 * 60_000;
  const prepared = new Map<string, string>();
  const result: Array<CloudflareWorkerContainer> = [];
  for (const plan of plans) {
    const references: Record<string, string> = {};
    for (const [name, raw] of Object.entries(plan.images)) {
      const source = object(raw);
      const reference = requiredString(
        source?.localReference ?? source?.reference,
        `Container ${plan.name} image`,
      );
      let image = prepared.get(reference);
      if (!image) {
        image =
          source?.localReference === undefined
            ? reference
            : await pushLocalContainerImage(api, accountId, reference, images);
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
  const deadline = Date.now() + 60_000;
  let version: Json;
  for (;;) {
    try {
      version = await api.request<Json>(
        'GET',
        apiPath`/accounts/${accountId}/workers/scripts/${workerName}/versions/${versionId}`,
      );
      break;
    } catch (cause) {
      if (
        !(cause instanceof CloudflareApiError) ||
        !cause.codes.includes(100_146) ||
        Date.now() >= deadline
      ) {
        throw cause;
      }
      await new Promise((resolve) => {
        setTimeout(resolve, Math.min(2000, deadline - Date.now()));
      });
    }
  }
  const versionBindings = object(version.resources)?.bindings;
  if (version.id !== versionId || !Array.isArray(versionBindings)) {
    throw new Error('The uploaded Container namespace could not be verified.');
  }
  const metadata: unknown = object(object(version.resources)?.script_runtime)?.containers;
  if (
    !Array.isArray(metadata) ||
    metadata.length !== options.containers.length ||
    options.containers.some((expected) => {
      const matching: Array<Json> = [];
      for (const item of metadata) {
        const entry = object(item);
        if (entry?.name === expected.name && entry.class_name === expected.class_name) {
          matching.push(entry);
        }
      }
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
    const matches = localNamespaceBindings(versionBindings, plan.className, workerName);
    const namespaces = new Set(matches.map((binding) => binding.namespace_id));
    if (matches.length === 0 || namespaces.size !== 1) {
      throw new Error(
        `Cloudflare Container ${plan.name} has no unambiguous uploaded local namespace.`,
      );
    }
    const namespace = requiredString([...namespaces][0], `Container ${plan.name} namespace`);
    if (!/^[a-f0-9]{32}$/.test(namespace)) {
      throw new Error('The uploaded Container namespace ID was invalid.');
    }
    const path = containerApplicationPath(accountId, namespace);
    let application: Json;
    try {
      application = await api.request<Json>('GET', path);
    } catch (cause) {
      if (!(cause instanceof CloudflareApiError) || cause.status !== 404) {
        throw cause;
      }
      application = await api.request<Json>(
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
    const confirmed = await api.request<Json>('GET', path);
    assertContainerApplicationIdentity(confirmed, plan, namespace);
    assertContainerApplicationSettings(confirmed, plan);
  }
}

function readAssetRuleFile(
  output: CfBuildOutput,
  name: '_headers' | '_redirects',
): string | undefined {
  if (!output.assetsDirectory) {
    return undefined;
  }
  try {
    return readFileSync(join(getWorkerAssetsDir(output.directory), name), 'utf8');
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
  const ignored = cloudflareAssetIgnore(directory);
  for (const entry of readdirSync(directory, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) {
      continue;
    }
    if (!entry.isFile()) {
      throw new Error('The Cloudflare asset output contains an unsupported entry.');
    }
    const path = join(entry.parentPath, entry.name);
    const relativeName = relative(directory, path);
    if (ignored.ignores(relativeName)) {
      continue;
    }
    const bytes = readFileSync(path);
    const hash = cloudflareAssetHash(bytes, extname(entry.name), createHasher);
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
  containers: Awaited<ReturnType<typeof readBuildOutput>>['containers'];
  modules: ReadonlyArray<CloudflareWorkerModule>;
  /** Every binding except secrets, whose values come from the caller. */
  bindings: ReadonlyArray<CloudflareWorkerBinding>;
  unsafeBindings: ReadonlyArray<CloudflareUnsafeWorkerBinding>;
  /** Names the Build Output declares as secrets, without values. */
  secretNames: ReadonlyArray<string>;
  /** Binding types the upload keeps from the source version when it omits them. */
  keepBindings: ReadonlySet<string>;
  exports: Json | undefined;
  placement: CloudflareWorkerPlacement | undefined;
  assetConfig: AssetConfig | undefined;
}>;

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
  const unsafe = object(config.unsafe);
  const metadata = object(unsafe?.metadata);
  const keepBindings: unknown = metadata?.keep_bindings;
  if (
    (unsafe && Object.keys(unsafe).some((key) => key !== 'metadata')) ||
    (metadata && Object.keys(metadata).some((key) => key !== 'keep_bindings')) ||
    (keepBindings !== undefined &&
      (!Array.isArray(keepBindings) || !keepBindings.every((type) => typeof type === 'string')))
  ) {
    throw new Error('Cloudflare Worker upload metadata has an unsupported setting.');
  }
  const bindings: Array<CloudflareWorkerBinding> = [];
  const unsafeBindings: Array<CloudflareUnsafeWorkerBinding> = [];
  const secretNames: Array<string> = [];
  for (const [name, value] of Object.entries(config.env ?? {})) {
    const binding: BuildOutputBinding = value;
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
  for (const name of ['_headers', '_redirects'] as const) {
    if (name === '_redirects' && !output.forwardAssetRedirects) {
      continue;
    }
    const content = readAssetRuleFile(output, name);
    if (content !== undefined) {
      modules.push({ name, type: 'text', content });
    }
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
    keepBindings: new Set<string>(Array.isArray(keepBindings) ? keepBindings : []),
    exports,
    placement: placementFromOutput(config.placement),
    assetConfig: assetConfigFromOutput(config.assets),
  };
}

/** A binding read back from Cloudflare: a version's or the Worker's current settings. */
type SourceBinding = { name: string; type: string };

function readSourceBindings(value: unknown, label: string): Array<SourceBinding> {
  if (!Array.isArray(value)) {
    throw new Error(`The ${label} Cloudflare Worker bindings could not be verified.`);
  }
  const bindings: Array<SourceBinding> = [];
  for (const entry of value) {
    const binding = object(entry);
    if (typeof binding?.name !== 'string' || typeof binding.type !== 'string') {
      throw new Error(`The ${label} Cloudflare Worker bindings could not be verified.`);
    }
    bindings.push({ name: binding.name, type: binding.type });
  }
  return bindings;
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
  explicitSecrets: Json;
}): Promise<{ bindings: Array<CloudflareWorkerBinding>; source: Array<SourceBinding> }> {
  const { api, accountId, workerName, worker, activeSecrets, explicitSecrets } = options;
  const candidateNames = new Set<string>([
    ...worker.bindings.map((binding) => binding.name),
    ...worker.unsafeBindings.map((binding) => binding.name),
  ]);
  const bindings: Array<CloudflareWorkerBinding> = [];
  for (const [name, value] of Object.entries(explicitSecrets)) {
    if (
      typeof value !== 'string' ||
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
  let source: Array<SourceBinding>;
  const versionId = activeSecrets?.versionId;
  if (activeSecrets) {
    const active = await api.request<Json>(
      'GET',
      apiPath`/accounts/${accountId}/workers/workers/${workerName}/versions/${activeSecrets.versionId}`,
    );
    if (active.id !== activeSecrets.versionId) {
      throw new Error('The active Cloudflare Worker bindings could not be verified.');
    }
    source = readSourceBindings(active.bindings ?? [], 'active');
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
      const settings = await api.request<Json>(
        'GET',
        apiPath`/accounts/${accountId}/workers/scripts/${workerName}/settings`,
      );
      source = readSourceBindings(settings.bindings ?? [], 'current');
    } catch (cause) {
      if (!(cause instanceof CloudflareApiError) || !cause.isNotFound()) {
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
  for (const name of worker.secretNames) {
    if (!provided.has(name) && !inherited.has(name)) {
      throw new Error(`Cloudflare secret ${name} has no value to upload.`);
    }
  }
  for (const name of inherited) {
    bindings.push({ name, type: 'inherit', ...(versionId ? { version_id: versionId } : {}) });
  }
  return { bindings, source };
}

/** Create the Worker unless it exists. A 409 means it exists, perhaps created concurrently. */
async function ensureCloudflareWorker(
  api: CloudflareApi,
  accountId: string,
  workerName: string,
  config: ParsedBuildOutputWorkerConfig,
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
  containerImages: CloudflareContainerImages;
}>;

/** Upload a version from the Build Output, and deploy it when asked. */
export async function uploadCloudflareWorkerVersion(
  upload: CloudflareWorkerVersionUpload,
): Promise<{ id: string; urls: Array<string> }> {
  const { api, accountId, output, workerName, deploy } = upload;
  const worker = await readCloudflareBuildOutputWorker(output, workerName);
  const { config } = worker;
  const explicitSecrets = upload.secretsFilePath
    ? object(JSON.parse(readFileSync(upload.secretsFilePath, 'utf8')))
    : {};
  if (!explicitSecrets) {
    throw new Error('The explicit Cloudflare secrets file was not readable.');
  }
  if (deploy) {
    await ensureCloudflareWorker(api, accountId, workerName, config);
  }
  const inherited = await inheritedBindings({
    api,
    accountId,
    workerName,
    worker,
    activeSecrets: output.activeSecrets,
    explicitSecrets,
  });
  const bindings = [...worker.bindings, ...inherited.bindings];
  const plans = containerPlansFromOutput(worker.containers, worker.exports, [
    ...worker.bindings,
    ...worker.unsafeBindings,
  ]);
  await preflightWorkflowExports(api, accountId, workerName, worker.exports);
  await preflightContainerApplications(api, accountId, plans, inherited.source, workerName);
  const containers = await prepareContainerMetadata(api, accountId, plans, upload.containerImages);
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
  const uploaded = await api.request<Json>(
    'POST',
    apiPath`/accounts/${accountId}/workers/workers/${workerName}/versions`,
    {
      ...(deploy ? { query: { deploy: true } } : {}),
      json: body,
      // Match cf's schema negotiation for Workflow exports and execution settings.
      ...(Object.values(worker.exports ?? {}).some((entry) => object(entry)?.type === 'workflow')
        ? { headers: { 'Cloudflare-Workers-Script-Api-Date': '2026-11-09' } }
        : {}),
    },
  );
  const versionId = uploaded.id;
  if (typeof versionId !== 'string' || !VERSION_ID.test(versionId)) {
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
  const urls: Array<string> = [];
  for (const url of Array.isArray(uploaded.urls) ? uploaded.urls : []) {
    if (typeof url === 'string') {
      urls.push(url);
    }
  }
  return { id: versionId, urls };
}

async function packageDependencies(
  directory: string,
): Promise<Pick<CloudflareWorkerScript, 'packageDependencies'>> {
  const dependencies = await readPackageDependencies(directory);
  return dependencies ? { packageDependencies: dependencies } : {};
}
