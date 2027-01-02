import { APP_NAME_PATTERN, PROJECT_SLUG_PATTERN, appCallBindingName } from './app-calls.ts';
import { canonicalJson } from './canonical-json.ts';
import { FLAGS_BINDING, isWorkerManifestWithFlags } from './flags.ts';
import type { RateLimitManifestBinding, VectorizeManifestBinding } from './index.ts';
import { isRecord } from './is-record.ts';
import {
  AI_SEARCH_MANIFEST_VERSION,
  ANALYTICS_AND_MEDIA_MANIFEST_VERSION,
  APP_CALLS_MANIFEST_VERSION,
  APP_CALL_SOCKETS_MANIFEST_VERSION,
  ARTIFACTS_MANIFEST_VERSION,
  BROWSER_MANIFEST_VERSION,
  DURABLE_OBJECTS_MANIFEST_VERSION,
  FLAGS_MANIFEST_VERSION,
  IMAGES_MANIFEST_VERSION,
  PIPELINES_MANIFEST_VERSION,
  RATE_LIMITS_MANIFEST_VERSION,
  SANDBOX_IMAGES_MANIFEST_VERSION,
  VECTORIZE_MANIFEST_VERSION,
  WORKER_LOADERS_MANIFEST_VERSION,
  WORKER_SETTINGS_MANIFEST_VERSION,
  WORKFLOWS_MANIFEST_VERSION,
  STORAGE_MANIFEST_VERSION,
  isSupportedManifestVersion,
  unsupportedManifestVersionMessage,
} from './manifest-version.ts';
import { isSandboxPlatformImage, sandboxImageNamesError } from './sandbox-images.ts';
import { isSandboxInstanceType, SANDBOX_INSTANCE_TYPE_RULE } from './sandbox-size.ts';
import { isR2LocationHint } from './storage.ts';
import {
  isVectorizeIndexName,
  MAX_PLATFORM_VECTORIZE_INDEX_NAME,
  vectorizeSettingsProblem,
} from './vectorize.ts';
import { isWorkflowSettings } from './workflows.ts';

export const MANIFEST_REDIRECT_RULE_STATUSES: ReadonlySet<number> = new Set([
  200, 301, 302, 303, 307, 308,
]);

// Each rule compiles a regex per request in dispatch, so cap every list at deploy ingest.
export const MAX_ROUTING_RULES = 2000;
export const MAX_REVALIDATE_QUERY_ALLOWLIST_ENTRIES: number = MAX_ROUTING_RULES;
const MAX_PAGES = 5000;
// Each distinct cron expression becomes one queue message and one Worker call per matching minute.
const MAX_CRON_EXPRESSIONS = 100;
// The scheduler parses every entry, shared expression or not, on each alarm.
const MAX_SCHEDULES = 1000;

const LITERAL_HOSTNAME_REGEX = /^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/;

type RoutingRuleKind = 'redirectRules' | 'fallbackRules';

// Lowercases `host` in place: dispatch compares the stored form with the lowercase `url.hostname`.
function validateRuleHost(
  rule: { host?: unknown },
  kind: RoutingRuleKind,
  sourceRef: string,
): string | null {
  if (rule.host === undefined) {
    return null;
  }
  if (typeof rule.host !== 'string') {
    return `invalid manifest shape: ${kind} entry ${sourceRef} host must be a string`;
  }
  const normalized = rule.host.toLowerCase();
  if (!LITERAL_HOSTNAME_REGEX.test(normalized)) {
    return `invalid manifest shape: ${kind} entry ${sourceRef} host must be a literal hostname (e.g. "www.example.com"; no scheme, port, path, or wildcards): ${JSON.stringify(rule.host)}`;
  }
  rule.host = normalized;
  return null;
}

function validateRoutingRules(rules: unknown, kind: RoutingRuleKind): string | null {
  if (rules === undefined) {
    return null;
  }
  if (!Array.isArray(rules)) {
    return `invalid manifest shape: ${kind} must be an array`;
  }
  if (rules.length > MAX_ROUTING_RULES) {
    return `invalid manifest shape: ${kind} has ${rules.length} entries, exceeds the ${MAX_ROUTING_RULES} per-list limit`;
  }
  const rewritesOnly = kind === 'fallbackRules';
  for (const rule of rules) {
    if (!isRecord(rule)) {
      return `invalid manifest shape: ${kind} entries must be objects`;
    }
    if (
      typeof rule.source !== 'string' ||
      typeof rule.destination !== 'string' ||
      typeof rule.status !== 'number'
    ) {
      return `invalid manifest shape: ${kind} entries must have string source, string destination, and numeric status`;
    }
    const sourceRef = JSON.stringify(rule.source);
    if (rewritesOnly && rule.status !== 200) {
      return `invalid manifest shape: ${kind} entry ${sourceRef} status must be 200 (fallbacks are rewrites only)`;
    }
    if (!rewritesOnly && !MANIFEST_REDIRECT_RULE_STATUSES.has(rule.status)) {
      return `invalid manifest shape: ${kind} entry ${sourceRef} status must be one of ${[...MANIFEST_REDIRECT_RULE_STATUSES].join(', ')} (200 = rewrite, 3xx = redirect)`;
    }
    // Rewrites (status 200) must stay internal: dispatch merges the request query itself, and
    // `//evil.com/x` parses cross-origin. 3xx redirects may carry a query and external Location.
    if (rule.status === 200) {
      const condition = rewritesOnly ? '' : ' when status is 200';
      if (rule.destination.includes('?')) {
        return `invalid manifest shape: ${kind} entry ${sourceRef} destination must not contain a query string${condition}`;
      }
      if (!rule.destination.startsWith('/')) {
        return `invalid manifest shape: ${kind} entry ${sourceRef} destination must be path-absolute (start with "/")${condition}`;
      }
      if (rule.destination.startsWith('//')) {
        return `invalid manifest shape: ${kind} entry ${sourceRef} destination must not start with "//" (protocol-relative URLs parse cross-origin; use a single-slash path-absolute destination)`;
      }
    }
    const hostError = validateRuleHost(rule, kind, sourceRef);
    if (hostError) {
      return hostError;
    }
  }
  return null;
}

function validateClassMigrations(
  path: string,
  migrations: unknown,
  fields: ReadonlyArray<string>,
  requireNonEmptyTag = false,
): string | null {
  if (migrations === undefined) {
    return null;
  }
  if (!Array.isArray(migrations)) {
    return `invalid manifest shape: ${path} must be an array`;
  }
  for (const migration of migrations) {
    if (!isRecord(migration)) {
      return `invalid manifest shape: ${path} entries must be objects`;
    }
    if (typeof migration.tag !== 'string' || (requireNonEmptyTag && migration.tag.length === 0)) {
      return `invalid manifest shape: ${path} entries must have a ${requireNonEmptyTag ? 'non-empty ' : ''}string tag`;
    }
    for (const field of fields) {
      const value = migration[field];
      if (
        value !== undefined &&
        (!Array.isArray(value) || !value.every((className) => typeof className === 'string'))
      ) {
        return `invalid manifest shape: ${path} ${field} must be an array of strings`;
      }
    }
  }
  return null;
}

/**
 * Check the shape of an incoming deploy manifest. Returns an error message, or `null` when valid.
 * Deploy code reads the manifest without re-checking, so run this before creating any deploy state.
 */
/**
 * An Artifacts binding name that still makes a valid namespace on a Void platform, which names
 * it `proj-<12 characters>-<binding>` in lowercase with `_` as `-`. Cloudflare allows 63
 * characters and no trailing `-`.
 */
const ARTIFACTS_BINDING_NAME = /^[A-Za-z](?:[A-Za-z0-9_]{0,43}[A-Za-z0-9])?$/;

function isPathList(list: unknown): list is Array<string> {
  return Array.isArray(list) && list.every((path) => typeof path === 'string');
}

export function validateManifestShape(manifest: unknown): string | null {
  if (!isRecord(manifest)) {
    return 'invalid manifest shape: expected a JSON object';
  }
  // Protects against a CLI newer than this platform. Its manifest can use
  // fields this platform ignores, so check the version before any field: the
  // deploy fails instead of shipping the app without them, and the error asks
  // for a platform upgrade. For example, a platform without Browser Run would
  // deploy a v6 manifest without its `bindings.browser`.
  const { version } = manifest;
  if (!isSupportedManifestVersion(version)) {
    return unsupportedManifestVersionMessage(version);
  }
  if (manifest.storage !== undefined) {
    if (version < STORAGE_MANIFEST_VERSION) {
      return 'invalid manifest shape: storage requires manifest version 5 or later';
    }
    if (
      !isRecord(manifest.storage) ||
      !isR2LocationHint(manifest.storage.locationHint) ||
      Object.keys(manifest.storage).some((key) => key !== 'locationHint')
    ) {
      return 'invalid manifest shape: storage.locationHint must be a supported R2 location hint';
    }
  }
  if (manifest.workerReadiness !== undefined && manifest.workerReadiness !== true) {
    return 'invalid manifest shape: workerReadiness must be true when present';
  }
  if (manifest.emailProtocolVersion !== undefined && manifest.emailProtocolVersion !== 1) {
    return 'invalid manifest shape: emailProtocolVersion must be 1';
  }
  if (
    manifest.migrationMode !== undefined &&
    manifest.migrationMode !== 'apply' &&
    manifest.migrationMode !== 'skip'
  ) {
    return 'invalid manifest shape: migrationMode must be apply or skip';
  }

  if (!isRecord(manifest.bindings)) {
    return 'invalid manifest shape: bindings must be an object';
  }
  const bindings = manifest.bindings;
  if (manifest.database !== undefined) {
    if (
      !isRecord(manifest.database) ||
      Object.keys(manifest.database).some((key) => key !== 'readReplication') ||
      (manifest.database.readReplication !== undefined &&
        typeof manifest.database.readReplication !== 'boolean')
    ) {
      return 'invalid manifest shape: database.readReplication must be a boolean';
    }
    if (!Array.isArray(bindings.d1) || bindings.d1.length === 0) {
      return 'invalid manifest shape: database requires a D1 binding';
    }
  }
  for (const key of ['d1', 'kv', 'r2', 'hyperdrive'] as const) {
    const bindingValue = bindings[key];
    if (bindingValue === undefined) {
      continue;
    }
    if (!Array.isArray(bindingValue) || !bindingValue.every((value) => typeof value === 'string')) {
      return `invalid manifest shape: bindings.${key} must be an array of strings`;
    }
  }
  for (const [key, minimum] of [
    ['browser', BROWSER_MANIFEST_VERSION],
    ['images', IMAGES_MANIFEST_VERSION],
    ['workersAi', WORKER_SETTINGS_MANIFEST_VERSION],
    ['versionMetadata', WORKER_SETTINGS_MANIFEST_VERSION],
    ['aiSearch', AI_SEARCH_MANIFEST_VERSION],
    ['media', ANALYTICS_AND_MEDIA_MANIFEST_VERSION],
    ['pipeline', PIPELINES_MANIFEST_VERSION],
  ] as const) {
    const name = bindings[key];
    if (name === undefined) {
      continue;
    }
    if (version < minimum) {
      return `invalid manifest shape: bindings.${key} requires manifest version ${minimum} or later`;
    }
    if (typeof name !== 'string' || !isApplicationBindingName(name)) {
      return `invalid manifest shape: bindings.${key} must be a valid binding name`;
    }
    const durable = isRecord(manifest.durableObjects) ? manifest.durableObjects.bindings : [];
    const others = otherBindingNames(manifest, { ...bindings, [key]: undefined });
    for (const binding of Array.isArray(durable) ? durable : []) {
      others.add(isRecord(binding) ? binding.bindingName : undefined);
    }
    if (others.has(name)) {
      return `invalid manifest shape: bindings.${key} must be unique among bindings and vars`;
    }
  }

  if (bindings.artifacts !== undefined) {
    const names = bindings.artifacts;
    if (version < ARTIFACTS_MANIFEST_VERSION) {
      return `invalid manifest shape: bindings.artifacts requires manifest version ${ARTIFACTS_MANIFEST_VERSION} or later`;
    }
    if (
      !Array.isArray(names) ||
      names.length === 0 ||
      !names.every(
        (name: unknown): name is string =>
          typeof name === 'string' && isApplicationBindingName(name),
      )
    ) {
      return 'invalid manifest shape: bindings.artifacts must be a non-empty array of valid binding names';
    }
    const unfit = names.find((name) => !ARTIFACTS_BINDING_NAME.test(name));
    if (unfit !== undefined) {
      return `invalid manifest shape: bindings.artifacts name "${unfit}" must start with a letter, use only letters, digits and "_", not end with "_", and have at most 45 characters, so its Artifacts namespace fits Cloudflare's rules`;
    }
    const others = otherBindingNames(manifest, { ...bindings, artifacts: undefined });
    const durable = isRecord(manifest.durableObjects) ? manifest.durableObjects.bindings : [];
    for (const binding of Array.isArray(durable) ? durable : []) {
      others.add(isRecord(binding) ? binding.bindingName : undefined);
    }
    if (new Set(names).size !== names.length || names.some((name) => others.has(name))) {
      return 'invalid manifest shape: bindings.artifacts must be unique among bindings and vars';
    }
    const lowercase = names.map((name) => name.toLowerCase());
    if (new Set(lowercase).size !== names.length) {
      return 'invalid manifest shape: bindings.artifacts names must differ by more than case, because each gets its own lowercase Artifacts namespace';
    }
  }

  for (const [key, minimum, isEntry, shape] of [
    [
      'rateLimits',
      RATE_LIMITS_MANIFEST_VERSION,
      isRateLimitManifestBinding,
      '{ name, namespace_id, simple: { limit, period }, scope }, with a valid binding name, a whole limit above 0, a period of 10 or 60, and "global" as the only scope',
    ],
    [
      'analyticsEngine',
      ANALYTICS_AND_MEDIA_MANIFEST_VERSION,
      isAnalyticsEngineManifestBinding,
      '{ name, dataset }, with a valid binding name and a dataset of up to 64 letters, digits, "_" and "-"',
    ],
    [
      'workerLoaders',
      WORKER_LOADERS_MANIFEST_VERSION,
      isWorkerLoaderManifestBinding,
      '{ name }, with a valid binding name',
    ],
    [
      'vectorize',
      VECTORIZE_MANIFEST_VERSION,
      isVectorizeManifestBinding,
      '{ name, indexName, dimensions, metric, metadataIndexes }, with a valid binding name and an index name of 2 to 46 lowercase letters, digits, "-" and "_" that starts with a letter and ends with a letter or digit',
    ],
  ] as const) {
    const entries = bindings[key];
    if (entries === undefined) {
      continue;
    }
    if (version < minimum) {
      return `invalid manifest shape: bindings.${key} requires manifest version ${minimum} or later`;
    }
    const invalid = `invalid manifest shape: bindings.${key} must be a non-empty array of ${shape}`;
    if (!Array.isArray(entries) || entries.length === 0) {
      return invalid;
    }
    const names: Array<string> = [];
    const settingsByIndex =
      key === 'vectorize' && entries.length > 1 ? new Map<string, string>() : undefined;
    for (const entry of entries) {
      if (!isEntry(entry)) {
        return invalid;
      }
      names.push(entry.name);
      // Provisioning creates each Vectorize index once, even when several bindings name it.
      if (settingsByIndex && 'indexName' in entry) {
        const { indexName, dimensions, metric, metadataIndexes = {} } = entry;
        const settings = canonicalJson({ dimensions, metric, metadataIndexes });
        const previous = settingsByIndex.get(indexName);
        if (previous !== undefined && previous !== settings) {
          return `invalid manifest shape: bindings.vectorize has different settings for index "${indexName}"`;
        }
        settingsByIndex.set(indexName, settings);
      }
    }
    const others = otherBindingNames(manifest, { ...bindings, [key]: undefined });
    const durable = isRecord(manifest.durableObjects) ? manifest.durableObjects.bindings : [];
    for (const binding of Array.isArray(durable) ? durable : []) {
      others.add(isRecord(binding) ? binding.bindingName : undefined);
    }
    if (new Set(names).size !== names.length || names.some((name) => others.has(name))) {
      return `invalid manifest shape: bindings.${key} names must be unique among bindings and vars`;
    }
  }

  if (bindings.pipeline !== undefined && !(Array.isArray(bindings.r2) && bindings.r2.length)) {
    return 'invalid manifest shape: bindings.pipeline requires an R2 binding';
  }

  if (manifest.queues !== undefined) {
    if (!Array.isArray(manifest.queues)) {
      return 'invalid manifest shape: queues must be an array';
    }
    for (const queue of manifest.queues) {
      if (!isRecord(queue)) {
        return 'invalid manifest shape: queues entries must be objects';
      }
      if (typeof queue.name !== 'string' || typeof queue.bindingName !== 'string') {
        return 'invalid manifest shape: queues entries must have string name and bindingName';
      }
      if (
        queue.maxConcurrency !== undefined &&
        (typeof queue.maxConcurrency !== 'number' ||
          !Number.isInteger(queue.maxConcurrency) ||
          queue.maxConcurrency < 1 ||
          queue.maxConcurrency > 250)
      ) {
        return 'invalid manifest shape: queues entry maxConcurrency must be an integer between 1 and 250';
      }
      for (const tuning of [
        'maxBatchSize',
        'maxBatchTimeout',
        'maxRetries',
        'retryDelay',
      ] as const) {
        const tuningValue = queue[tuning];
        if (tuningValue === undefined) {
          continue;
        }
        if (typeof tuningValue !== 'number' || !Number.isFinite(tuningValue)) {
          return `invalid manifest shape: queues entry ${tuning} must be a finite number`;
        }
      }
    }
  }

  if (manifest.schedules !== undefined) {
    if (!Array.isArray(manifest.schedules)) {
      return 'invalid manifest shape: schedules must be an array';
    }
    if (manifest.schedules.length > MAX_SCHEDULES) {
      return `invalid manifest shape: schedules has ${manifest.schedules.length} entries, exceeds the ${MAX_SCHEDULES} per-project limit`;
    }
    const cronExpressions = new Set<string>();
    for (const schedule of manifest.schedules) {
      if (!isRecord(schedule)) {
        return 'invalid manifest shape: schedules entries must be objects';
      }
      if (typeof schedule.name !== 'string' || typeof schedule.cron !== 'string') {
        return 'invalid manifest shape: schedules entries must have string name and cron';
      }
      cronExpressions.add(schedule.cron);
    }
    if (cronExpressions.size > MAX_CRON_EXPRESSIONS) {
      return `invalid manifest shape: schedules has ${cronExpressions.size} distinct cron expressions, exceeds the ${MAX_CRON_EXPRESSIONS} per-project limit`;
    }
  }

  if (manifest.prerender !== undefined) {
    if (
      !Array.isArray(manifest.prerender) ||
      !manifest.prerender.every((x) => typeof x === 'string')
    ) {
      return 'invalid manifest shape: prerender must be an array of strings';
    }
  }

  if (manifest.vars !== undefined) {
    if (!isRecord(manifest.vars)) {
      return 'invalid manifest shape: vars must be an object';
    }
    for (const [k, v] of Object.entries(manifest.vars)) {
      if (typeof v !== 'string') {
        return `invalid manifest shape: vars.${k} must be a string`;
      }
    }
  }

  if (manifest.migrations !== undefined) {
    if (!isRecord(manifest.migrations)) {
      return 'invalid manifest shape: migrations must be an object';
    }
    const mig = manifest.migrations;
    // `dialect` and `pending` are read unconditionally by the migration
    // dispatch path (`manifest.migrations.pending > 0`). A wrong-typed value
    // would reach the CF migration runner and crash mid-deploy.
    if (mig.dialect !== undefined) {
      const allowed = ['sqlite', 'postgresql', 'mysql'];
      if (typeof mig.dialect !== 'string' || !allowed.includes(mig.dialect)) {
        return `invalid manifest shape: migrations.dialect must be one of ${allowed.join(', ')}`;
      }
    }
    if (mig.pending !== undefined) {
      if (typeof mig.pending !== 'number' || !Number.isInteger(mig.pending) || mig.pending < 0) {
        return 'invalid manifest shape: migrations.pending must be a non-negative integer';
      }
    }
    if (
      mig.names !== undefined &&
      (!Array.isArray(mig.names) || mig.names.some((name) => typeof name !== 'string'))
    ) {
      return 'invalid manifest shape: migrations.names must be an array of strings';
    }
    if (mig.protocolVersion !== undefined && mig.protocolVersion !== 2) {
      return 'invalid manifest shape: migrations.protocolVersion must be 2';
    }
    if (
      mig.classifierVersion !== undefined &&
      (typeof mig.classifierVersion !== 'number' || !Number.isInteger(mig.classifierVersion))
    ) {
      return 'invalid manifest shape: migrations.classifierVersion must be an integer';
    }
    if (mig.migrationListHash !== undefined && typeof mig.migrationListHash !== 'string') {
      return 'invalid manifest shape: migrations.migrationListHash must be a string';
    }
    if (mig.stability !== undefined && mig.stability !== 'stable' && mig.stability !== 'legacy') {
      return 'invalid manifest shape: migrations.stability must be stable or legacy';
    }
  }

  if (manifest.auth !== undefined && typeof manifest.auth !== 'boolean') {
    return 'invalid manifest shape: auth must be a boolean';
  }

  if (manifest.ssr !== undefined && typeof manifest.ssr !== 'boolean') {
    return 'invalid manifest shape: ssr must be a boolean';
  }

  if (manifest.filesFirst !== undefined && manifest.filesFirst !== true) {
    return 'invalid manifest shape: filesFirst must be true when present';
  }

  for (const key of [
    'workerMain',
    'compatibilityDate',
    'hashedAssetsPrefix',
    'framework',
  ] as const) {
    if (manifest[key] !== undefined && typeof manifest[key] !== 'string') {
      return `invalid manifest shape: ${key} must be a string`;
    }
  }

  if (manifest.assetManifestVersion !== undefined) {
    // Direct-to-R2 deploys require v2 (declares blake3 + md5 + size per asset).
    // The handler enforces v2 with its own error message; this shape check
    // accepts 1 here so the layered error is the one users see.
    if (manifest.assetManifestVersion !== 1 && manifest.assetManifestVersion !== 2) {
      return 'invalid manifest shape: assetManifestVersion must be 1 or 2';
    }
  }

  if (manifest.compatibilityFlags !== undefined) {
    if (
      !Array.isArray(manifest.compatibilityFlags) ||
      !manifest.compatibilityFlags.every((x) => typeof x === 'string')
    ) {
      return 'invalid manifest shape: compatibilityFlags must be an array of strings';
    }
  }

  // Per-project worker limit overrides (void.json `worker.limits`). Shape-only
  // here; the plan ceiling (`maxCpuMsPerRequest`) is enforced by the deploy
  // handler once the authenticated user's plan is in scope.
  if (manifest.limits !== undefined) {
    if (!isRecord(manifest.limits)) {
      return 'invalid manifest shape: limits must be an object';
    }
    const limits = manifest.limits;
    if (limits.cpuMs !== undefined) {
      if (
        typeof limits.cpuMs !== 'number' ||
        !Number.isSafeInteger(limits.cpuMs) ||
        limits.cpuMs < 1
      ) {
        return 'invalid manifest shape: limits.cpuMs must be a positive integer';
      }
    }
    if (limits.subRequests !== undefined) {
      if (version < WORKER_SETTINGS_MANIFEST_VERSION) {
        return `invalid manifest shape: limits.subRequests requires manifest version ${WORKER_SETTINGS_MANIFEST_VERSION} or later`;
      }
      if (
        typeof limits.subRequests !== 'number' ||
        !Number.isSafeInteger(limits.subRequests) ||
        limits.subRequests < 1
      ) {
        return 'invalid manifest shape: limits.subRequests must be a positive integer';
      }
    }
  }

  const appCallsError = validateAppCalls(manifest, version, otherBindingNames(manifest, bindings));
  if (appCallsError) {
    return appCallsError;
  }

  if (manifest.placement !== undefined) {
    if (version < WORKER_SETTINGS_MANIFEST_VERSION) {
      return `invalid manifest shape: placement requires manifest version ${WORKER_SETTINGS_MANIFEST_VERSION} or later`;
    }
    const placement = manifest.placement;
    if (
      !isRecord(placement) ||
      (placement.mode !== 'smart' && placement.mode !== 'off') ||
      Object.keys(placement).some((key) => key !== 'mode' && key !== 'hint') ||
      (placement.hint !== undefined && typeof placement.hint !== 'string')
    ) {
      return 'invalid manifest shape: placement must be { mode: "smart" | "off", hint?: string }';
    }
  }

  if (manifest.type !== undefined) {
    const allowed = ['void', 'spa', 'static', 'framework'];
    if (typeof manifest.type !== 'string' || !allowed.includes(manifest.type)) {
      return `invalid manifest shape: type must be one of ${allowed.join(', ')}`;
    }
  }

  if (manifest.assetConfig !== undefined) {
    if (!isRecord(manifest.assetConfig)) {
      return 'invalid manifest shape: assetConfig must be an object';
    }
    const assetConfig = manifest.assetConfig;
    if (
      assetConfig.not_found_handling !== undefined &&
      (typeof assetConfig.not_found_handling !== 'string' ||
        !['none', 'single-page-application', '404-page'].includes(assetConfig.not_found_handling))
    ) {
      return 'invalid manifest shape: assetConfig.not_found_handling must be one of none, single-page-application, 404-page';
    }
    if (
      assetConfig.html_handling !== undefined &&
      (typeof assetConfig.html_handling !== 'string' ||
        !['auto-trailing-slash', 'force-trailing-slash', 'drop-trailing-slash', 'none'].includes(
          assetConfig.html_handling,
        ))
    ) {
      return 'invalid manifest shape: assetConfig.html_handling must be one of auto-trailing-slash, force-trailing-slash, drop-trailing-slash, none';
    }
  }

  if (manifest.revalidate !== undefined && typeof manifest.revalidate !== 'number') {
    if (!isRecord(manifest.revalidate)) {
      return 'invalid manifest shape: revalidate must be a number or object';
    }
    for (const [pathname, value] of Object.entries(manifest.revalidate)) {
      if (typeof value !== 'number') {
        return `invalid manifest shape: revalidate.${pathname} must be a number`;
      }
    }
  }

  if (manifest.headerRules !== undefined) {
    if (!Array.isArray(manifest.headerRules)) {
      return 'invalid manifest shape: headerRules must be an array';
    }
    for (const rule of manifest.headerRules) {
      if (!isRecord(rule)) {
        return 'invalid manifest shape: headerRules entries must be objects';
      }
      if (typeof rule.pattern !== 'string') {
        return 'invalid manifest shape: headerRules entries must have a string pattern';
      }
      if (!Array.isArray(rule.headers)) {
        return 'invalid manifest shape: headerRules entries must have a headers array';
      }
      for (const pair of rule.headers) {
        if (
          !Array.isArray(pair) ||
          pair.length !== 2 ||
          typeof pair[0] !== 'string' ||
          typeof pair[1] !== 'string'
        ) {
          return 'invalid manifest shape: headerRules headers entries must be [name, value] string pairs';
        }
      }
    }
  }

  if (manifest.alwaysUseHttps !== undefined && typeof manifest.alwaysUseHttps !== 'boolean') {
    return 'invalid manifest shape: alwaysUseHttps must be a boolean';
  }
  if (manifest.subdomains !== undefined && typeof manifest.subdomains !== 'boolean') {
    return 'invalid manifest shape: subdomains must be a boolean';
  }

  const redirectRulesError = validateRoutingRules(manifest.redirectRules, 'redirectRules');
  if (redirectRulesError) {
    return redirectRulesError;
  }

  if (manifest.revalidateQueryAllowlist !== undefined) {
    if (!isRecord(manifest.revalidateQueryAllowlist)) {
      return 'invalid manifest shape: revalidateQueryAllowlist must be an object';
    }
    const entries = Object.entries(manifest.revalidateQueryAllowlist);
    if (entries.length > MAX_REVALIDATE_QUERY_ALLOWLIST_ENTRIES) {
      return `invalid manifest shape: revalidateQueryAllowlist has ${entries.length} entries, exceeds the ${MAX_REVALIDATE_QUERY_ALLOWLIST_ENTRIES} entry limit`;
    }
    for (const [pattern, value] of entries) {
      if (pattern === '') {
        return 'invalid manifest shape: revalidateQueryAllowlist must not include an empty pattern';
      }
      if (!Array.isArray(value)) {
        return `invalid manifest shape: revalidateQueryAllowlist entry ${JSON.stringify(pattern)} must be an array of strings`;
      }
      for (const param of value) {
        if (typeof param !== 'string') {
          return `invalid manifest shape: revalidateQueryAllowlist entry ${JSON.stringify(pattern)} must contain only strings`;
        }
      }
    }
  }

  if (manifest.pages !== undefined) {
    if (!Array.isArray(manifest.pages)) {
      return 'invalid manifest shape: pages must be an array';
    }
    if (manifest.pages.length > MAX_PAGES) {
      return `invalid manifest shape: pages has ${manifest.pages.length} entries, exceeds the ${MAX_PAGES} entry limit`;
    }
    for (const entry of manifest.pages as Array<unknown>) {
      if (!isRecord(entry)) {
        return 'invalid manifest shape: each pages entry must be an object';
      }
      if (typeof entry.pattern !== 'string' || entry.pattern === '') {
        return 'invalid manifest shape: pages entry pattern must be a string';
      }
      if (entry.revalidate !== undefined && typeof entry.revalidate !== 'number') {
        return 'invalid manifest shape: pages entry revalidate must be a number';
      }
    }
  }

  if (manifest.pageMiddleware !== undefined) {
    const lists: unknown = manifest.pageMiddleware;
    if (!Array.isArray(lists) || !lists.every(isPathList)) {
      return 'invalid manifest shape: pageMiddleware must be an array of path lists';
    }
    const count = lists.reduce((sum, list) => sum + list.length + 1, 0);
    if (count > MAX_PAGES * 2) {
      return `invalid manifest shape: pageMiddleware has ${count} entries, exceeds the ${MAX_PAGES * 2} entry limit`;
    }
  }

  if (manifest.pathRevalidate !== undefined) {
    if (!isRecord(manifest.pathRevalidate)) {
      return 'invalid manifest shape: pathRevalidate must be an object';
    }
    for (const [pathname, value] of Object.entries(manifest.pathRevalidate)) {
      if (typeof value !== 'number') {
        return `invalid manifest shape: pathRevalidate.${pathname} must be a number`;
      }
    }
  }

  const fallbackRulesError = validateRoutingRules(manifest.fallbackRules, 'fallbackRules');
  if (fallbackRulesError) {
    return fallbackRulesError;
  }

  if (manifest.websocket !== undefined) {
    if (!isRecord(manifest.websocket)) {
      return 'invalid manifest shape: websocket must be an object';
    }
    const websocket = manifest.websocket;
    if (!Array.isArray(websocket.routes)) {
      return 'invalid manifest shape: websocket.routes must be an array';
    }
    for (const route of websocket.routes) {
      if (!isRecord(route)) {
        return 'invalid manifest shape: websocket.routes entries must be objects';
      }
      if (!isClassName(route.className)) {
        return 'invalid manifest shape: websocket.routes entries must have a className that is a JavaScript class name';
      }
      if (route.bindingName !== undefined && typeof route.bindingName !== 'string') {
        return 'invalid manifest shape: websocket.routes entry bindingName must be a string';
      }
    }
    if (!Array.isArray(websocket.classes) || !websocket.classes.every(isClassName)) {
      return 'invalid manifest shape: websocket.classes must be an array of JavaScript class names';
    }
    const migrationsError = validateClassMigrations(
      'websocket.migrations',
      websocket.migrations,
      ['newClasses', 'newSqliteClasses', 'deletedClasses'],
      true,
    );
    if (migrationsError) {
      return migrationsError;
    }
  }

  if (manifest.sandbox !== undefined) {
    // Static and SPA deploys create no Worker script, so a sandbox could never be wired.
    if (manifest.type === 'static' || manifest.type === 'spa') {
      return 'sandbox is not supported for static/spa deployments';
    }
    if (!isRecord(manifest.sandbox)) {
      return 'invalid manifest shape: sandbox must be an object';
    }
    const sandbox = manifest.sandbox;
    for (const key of ['bindingName', 'className', 'containerName']) {
      if (typeof sandbox[key] !== 'string' || sandbox[key].length === 0) {
        return `invalid manifest shape: sandbox.${key} must be a non-empty string`;
      }
    }
    const image = sandbox.image;
    if (typeof image !== 'string' || image.length === 0) {
      return 'invalid manifest shape: sandbox.image must be a non-empty string';
    }
    if (isLocalImageReference(image)) {
      return 'invalid manifest shape: sandbox.image must be a registry image reference';
    }
    if (sandbox.images !== undefined) {
      if (version < SANDBOX_IMAGES_MANIFEST_VERSION) {
        return `invalid manifest shape: sandbox.images requires manifest version ${SANDBOX_IMAGES_MANIFEST_VERSION} or later`;
      }
      if (!isRecord(sandbox.images)) {
        return 'invalid manifest shape: sandbox.images must be an object';
      }
      const namesError = sandboxImageNamesError(Object.keys(sandbox.images));
      if (namesError) {
        return `invalid manifest shape: sandbox.images ${namesError}`;
      }
      for (const [name, reference] of Object.entries(sandbox.images)) {
        if (!isSandboxPlatformImage(reference)) {
          return `invalid manifest shape: sandbox.images.${name} must be a digest-pinned Cloudflare registry image of at most 400 characters`;
        }
      }
    }
    if (sandbox.instanceType !== undefined && !isSandboxInstanceType(sandbox.instanceType)) {
      return `invalid manifest shape: sandbox.instanceType ${SANDBOX_INSTANCE_TYPE_RULE}`;
    }
    if (
      sandbox.maxInstances !== undefined &&
      (typeof sandbox.maxInstances !== 'number' ||
        !Number.isInteger(sandbox.maxInstances) ||
        sandbox.maxInstances < 1)
    ) {
      return 'invalid manifest shape: sandbox.maxInstances must be a positive integer';
    }
    const migrationsError = validateClassMigrations('sandbox.migrations', sandbox.migrations, [
      'newSqliteClasses',
      'deletedClasses',
    ]);
    if (migrationsError) {
      return migrationsError;
    }
  }

  if (manifest.live !== undefined) {
    if (!isRecord(manifest.live)) {
      return 'invalid manifest shape: live must be an object';
    }
    const live = manifest.live;
    for (const key of ['bindingName', 'className']) {
      if (typeof live[key] !== 'string' || live[key].length === 0) {
        return `invalid manifest shape: live.${key} must be a non-empty string`;
      }
    }
    if (!isClassName(live.className)) {
      return 'invalid manifest shape: live.className must be a JavaScript class name';
    }
    if (live.storage !== 'sqlite') {
      return 'invalid manifest shape: live.storage must be "sqlite"';
    }
    if (!Array.isArray(live.classes) || !live.classes.every((x) => typeof x === 'string')) {
      return 'invalid manifest shape: live.classes must be an array of strings';
    }
    const migrationsError = validateClassMigrations('live.migrations', live.migrations, [
      'newSqliteClasses',
    ]);
    if (migrationsError) {
      return migrationsError;
    }
  }

  if (manifest.workflows !== undefined) {
    if (
      version < WORKFLOWS_MANIFEST_VERSION ||
      !Array.isArray(manifest.workflows) ||
      !manifest.workflows.length ||
      manifest.type !== 'void'
    ) {
      return 'invalid manifest shape: workflows requires a Void Worker and at least one local definition on manifest version 7 or later';
    }
    const names = otherBindingNames(manifest, bindings);
    const classes = new Set<string>();
    if (isRecord(manifest.sandbox)) {
      names.add(manifest.sandbox.bindingName);
    }
    const durable = manifest.durableObjects;
    if (isRecord(durable) && Array.isArray(durable.bindings)) {
      for (const entry of durable.bindings) {
        if (isRecord(entry)) {
          names.add(entry.bindingName);
          if (typeof entry.className === 'string') {
            classes.add(entry.className);
          }
        }
      }
    }
    for (const entry of manifest.workflows) {
      if (
        !isRecord(entry) ||
        Object.keys(entry).some(
          (key) => key !== 'bindingName' && key !== 'className' && key !== 'settings',
        ) ||
        typeof entry.bindingName !== 'string' ||
        (entry.settings !== undefined && !isWorkflowSettings(entry.settings)) ||
        !/^WORKFLOW_[A-Z0-9_]{1,120}$/.test(entry.bindingName) ||
        typeof entry.className !== 'string' ||
        !/^[A-Za-z][A-Za-z0-9]{0,126}$/.test(entry.className) ||
        names.has(entry.bindingName) ||
        classes.has(entry.className)
      ) {
        return 'invalid manifest shape: workflows must declare unique local Workflow bindings and classes';
      }
      names.add(entry.bindingName);
      classes.add(entry.className);
    }
  }

  if (manifest.durableObjects !== undefined) {
    const durable = manifest.durableObjects;
    if (
      version < DURABLE_OBJECTS_MANIFEST_VERSION ||
      !isRecord(durable) ||
      !Array.isArray(durable.bindings)
    ) {
      return 'invalid manifest shape: durableObjects requires manifest version 4 or later and a bindings array';
    }
    if (durable.bindings.length > 32) {
      return 'invalid manifest shape: at most 32 custom Durable Objects are supported';
    }
    const names = new Set<string>();
    const classes = new Set<string>();
    const otherBindings = otherBindingNames(manifest, bindings);
    for (const binding of durable.bindings) {
      if (
        !isRecord(binding) ||
        Object.keys(binding).some(
          (key) => !['bindingName', 'className', 'storage'].includes(key),
        ) ||
        typeof binding.bindingName !== 'string' ||
        !isApplicationBindingName(binding.bindingName) ||
        typeof binding.className !== 'string' ||
        !/^[A-Za-z_$][\w$]{0,127}$/.test(binding.className) ||
        binding.storage !== 'sqlite'
      ) {
        return 'invalid manifest shape: custom Durable Objects require local SQLite classes and valid binding names';
      }
      if (
        names.has(binding.bindingName) ||
        classes.has(binding.className) ||
        otherBindings.has(binding.bindingName)
      ) {
        return 'invalid manifest shape: custom Durable Object bindings and classes must be unique';
      }
      names.add(binding.bindingName);
      classes.add(binding.className);
    }
  }
  if (version >= FLAGS_MANIFEST_VERSION && bindings.flagship !== undefined) {
    if (bindings.flagship !== true) {
      return 'invalid manifest shape: bindings.flagship must be true';
    }
    if (!isWorkerManifestWithFlags(manifest)) {
      return 'invalid manifest shape: feature flags require a Worker deployment';
    }
    const names = otherBindingNames(manifest, bindings);
    if (isRecord(manifest.sandbox)) {
      names.add(manifest.sandbox.bindingName);
    }
    const durable = isRecord(manifest.durableObjects) ? manifest.durableObjects.bindings : [];
    for (const entries of [durable, manifest.workflows]) {
      for (const entry of Array.isArray(entries) ? entries : []) {
        if (isRecord(entry)) {
          names.add(entry.bindingName);
        }
      }
    }
    if (names.has(FLAGS_BINDING)) {
      return `invalid manifest shape: ${FLAGS_BINDING} is reserved for feature flags`;
    }
  }
  return null;
}

// One entry per route file, plus the auth routes in front of them.
const MAX_APP_CALL_ROUTES = MAX_PAGES + 3;
const MAX_APP_CALL_NAMES = 100;
const APP_CALL_METHODS: ReadonlySet<unknown> = new Set([
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'OPTIONS',
]);

/** `apps`, `callers` and the routes other apps can call (record 0105). */
function validateAppCalls(
  manifest: Readonly<{
    apps?: unknown;
    callers?: unknown;
    appCallRoutes?: unknown;
    appCallSocketRoutes?: unknown;
  }>,
  version: number,
  boundNames: ReadonlySet<unknown>,
): string | null {
  for (const key of ['apps', 'callers', 'appCallRoutes', 'appCallSocketRoutes'] as const) {
    const since =
      key === 'appCallSocketRoutes'
        ? APP_CALL_SOCKETS_MANIFEST_VERSION
        : APP_CALLS_MANIFEST_VERSION;
    if (manifest[key] !== undefined && version < since) {
      return `invalid manifest shape: ${key} requires manifest version ${since} or later`;
    }
  }
  for (const key of ['apps', 'callers'] as const) {
    const declared = manifest[key];
    if (declared === undefined) {
      continue;
    }
    if (!isRecord(declared) || Object.keys(declared).length > MAX_APP_CALL_NAMES) {
      return `invalid manifest shape: ${key} must be an object with at most ${MAX_APP_CALL_NAMES} entries`;
    }
    const bindings = new Set<string>();
    for (const [name, entry] of Object.entries(declared)) {
      if (!APP_NAME_PATTERN.test(name)) {
        return `invalid manifest shape: ${key} name "${name}" must start with a letter and use only letters, digits, "_" and "-"`;
      }
      const binding = appCallBindingName(name);
      if (bindings.has(binding)) {
        return `invalid manifest shape: ${key} names must differ by more than case and "-" versus "_"`;
      }
      if (key === 'apps' && boundNames.has(binding)) {
        return `invalid manifest shape: apps.${name} needs the binding name ${binding}, which a var or another binding has`;
      }
      bindings.add(binding);
      if (
        !isRecord(entry) ||
        Object.keys(entry).some((field) => field !== 'project') ||
        typeof entry.project !== 'string' ||
        !PROJECT_SLUG_PATTERN.test(entry.project)
      ) {
        return `invalid manifest shape: ${key}.${name}.project must be a project slug`;
      }
    }
  }
  const { callers } = manifest;
  for (const key of ['appCallRoutes', 'appCallSocketRoutes'] as const) {
    const routes = manifest[key];
    if (routes === undefined) {
      continue;
    }
    if (!isRecord(callers)) {
      return `invalid manifest shape: ${key} requires callers`;
    }
    if (!Array.isArray(routes) || routes.length > MAX_APP_CALL_ROUTES) {
      return `invalid manifest shape: ${key} must be an array of at most ${MAX_APP_CALL_ROUTES} routes`;
    }
    for (const route of routes) {
      if (
        !isRecord(route) ||
        Object.keys(route).some((field) => !['pattern', 'methods', 'apps'].includes(field)) ||
        typeof route.pattern !== 'string' ||
        !route.pattern.startsWith('/') ||
        (route.methods !== undefined &&
          (!Array.isArray(route.methods) ||
            !route.methods.every((method) => APP_CALL_METHODS.has(method)))) ||
        !Array.isArray(route.apps) ||
        !route.apps.every((app) => typeof app === 'string' && Object.hasOwn(callers, app))
      ) {
        return `invalid manifest shape: ${key} entries must have a route pattern, HTTP methods, and apps named in callers`;
      }
    }
  }
  return null;
}

/** The platform writes these names into the script that hosts each class. */
function isClassName(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z_$][\w$]*$/.test(value);
}

/** A binding name the application may own: not reserved for the platform. */
function isApplicationBindingName(name: string): boolean {
  return (
    /^[A-Za-z_$][\w$]{0,127}$/.test(name) &&
    !name.startsWith('__') &&
    !['ASSETS', 'SEND_EMAIL', 'USAGE_EVENTS_QUEUE'].includes(name)
  );
}

const RATE_LIMIT_FIELDS: ReadonlySet<string> = new Set(['name', 'namespace_id', 'simple', 'scope']);

/** Refuses fields it doesn't know, so an option Cloudflare adds later is never dropped silently. */
function isRateLimitManifestBinding(value: unknown): value is RateLimitManifestBinding {
  return (
    isRecord(value) &&
    Object.keys(value).every((key) => RATE_LIMIT_FIELDS.has(key)) &&
    typeof value.name === 'string' &&
    isApplicationBindingName(value.name) &&
    typeof value.namespace_id === 'string' &&
    isRecord(value.simple) &&
    Object.keys(value.simple).every((key) => key === 'limit' || key === 'period') &&
    Number.isInteger(value.simple.limit) &&
    Number(value.simple.limit) > 0 &&
    (value.simple.period === 10 || value.simple.period === 60) &&
    (value.scope === undefined || value.scope === 'global')
  );
}

function isAnalyticsEngineManifestBinding(
  value: unknown,
): value is { name: string; dataset: string } {
  return (
    isRecord(value) &&
    Object.keys(value).every((key) => key === 'name' || key === 'dataset') &&
    typeof value.name === 'string' &&
    isApplicationBindingName(value.name) &&
    typeof value.dataset === 'string' &&
    /^[\w-]{1,64}$/.test(value.dataset)
  );
}

const VECTORIZE_FIELDS: ReadonlySet<string> = new Set([
  'name',
  'indexName',
  'dimensions',
  'metric',
  'metadataIndexes',
]);

function isVectorizeManifestBinding(value: unknown): value is VectorizeManifestBinding {
  return (
    isRecord(value) &&
    Object.keys(value).every((key) => VECTORIZE_FIELDS.has(key)) &&
    typeof value.name === 'string' &&
    isApplicationBindingName(value.name) &&
    isVectorizeIndexName(value.indexName, MAX_PLATFORM_VECTORIZE_INDEX_NAME) &&
    vectorizeSettingsProblem({
      dimensions: value.dimensions,
      metric: value.metric,
      metadataIndexes: value.metadataIndexes,
    }) === undefined
  );
}

function isWorkerLoaderManifestBinding(value: unknown): value is { name: string } {
  return (
    isRecord(value) &&
    Object.keys(value).every((key) => key === 'name') &&
    typeof value.name === 'string' &&
    isApplicationBindingName(value.name)
  );
}

/** The entries of an array field of an unvalidated object, or none. */
function untrustedEntries(value: unknown, key: string): ReadonlyArray<unknown> {
  const entries = isRecord(value) ? value[key] : undefined;
  return Array.isArray(entries) ? entries : [];
}

/** A string field of an unvalidated object. */
function untrustedName(value: unknown, key: string): string | undefined {
  const name = isRecord(value) ? value[key] : undefined;
  return typeof name === 'string' ? name : undefined;
}

/**
 * Every name a manifest binds for its app, from any release: earlier ones list WebSocket and live
 * classes only on their own. Vars are not included. Reads the `bindings` fields by shape, a name
 * or an array of names or named objects, so a new kind of binding is included without a change
 * here. Skips malformed fields, because validation calls it too.
 */
export function manifestBindingNames(manifest: unknown): Set<string> {
  if (!isRecord(manifest)) {
    return new Set();
  }
  const { bindings, websocket, durableObjects } = manifest;
  const routes = untrustedEntries(websocket, 'routes');
  const routed = new Set<unknown>(routes.map((route) => untrustedName(route, 'className')));
  const names = [
    ...Object.values(isRecord(bindings) ? bindings : {})
      .flat()
      .map((entry) => (isRecord(entry) ? entry.name : entry)),
    ...(isWorkerManifestWithFlags(manifest) ? [FLAGS_BINDING] : []),
    ...[
      ...untrustedEntries(manifest, 'queues'),
      ...untrustedEntries(manifest, 'workflows'),
      ...untrustedEntries(durableObjects, 'bindings'),
      manifest.live,
    ].map((entry) => untrustedName(entry, 'bindingName')),
    ...routes.map(
      (route) => untrustedName(route, 'bindingName') ?? untrustedName(route, 'className'),
    ),
    // A class listed without its route is bound to its own name.
    ...untrustedEntries(websocket, 'classes').filter((className) => !routed.has(className)),
  ];
  return new Set(names.filter((name) => typeof name === 'string'));
}

/** Every binding and var name other than Durable Objects, Workflows and feature flags. */
function otherBindingNames(
  // oxlint-disable-next-line quality/no-unsafe-dictionary-type -- Reads untrusted manifest fields before their shape is validated.
  manifest: Record<string, unknown>,
  // oxlint-disable-next-line quality/no-unsafe-dictionary-type -- Reads untrusted manifest fields before their shape is validated.
  bindings: Record<string, unknown>,
): Set<unknown> {
  return new Set([
    ...manifestBindingNames({
      ...manifest,
      bindings: { ...bindings, flagship: undefined },
      durableObjects: undefined,
      workflows: undefined,
    }),
    ...Object.keys(isRecord(manifest.vars) ? manifest.vars : {}),
  ]);
}

function isLocalImageReference(image: string): boolean {
  return (
    image.startsWith('.') || image.startsWith('/') || image.toLowerCase().includes('dockerfile')
  );
}
