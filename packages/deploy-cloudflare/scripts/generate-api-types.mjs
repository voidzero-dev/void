#!/usr/bin/env node
/**
 * Generate TypeScript types for the Cloudflare endpoints Void calls.
 *
 * Reads Cloudflare's OpenAPI schema at a pinned commit of github.com/cloudflare/api-schemas,
 * keeps only the operations listed in `ENDPOINTS` and the components they reference, then runs
 * openapi-typescript into src/api/__generated__/cloudflare-openapi.ts.
 *
 *   vp run --filter @void/deploy-cloudflare generate:api-types
 *   node scripts/generate-api-types.mjs --spec ./openapi.json   # use a local copy
 *
 * To call a new endpoint, add it to `ENDPOINTS` and run the script. To move to a newer schema,
 * change `SPEC_COMMIT` and review the diff of the generated file.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import openapiTS, { astToString } from 'openapi-typescript';
import { dirname, join } from 'pathslash';

const SPEC_COMMIT = '4b88491e06ea1871375087260affdc377e642bed';
const SPEC_URL = `https://raw.githubusercontent.com/cloudflare/api-schemas/${SPEC_COMMIT}/openapi.json`;

const account = '/accounts/{account_id}';
const script = `${account}/workers/scripts/{script_name}`;
const worker = `${account}/workers/workers/{worker_id}`;
const dispatchScript = `${account}/workers/dispatch/namespaces/{dispatch_namespace}/scripts/{script_name}`;
const zone = '/zones/{zone_id}';

/** Every Cloudflare operation Void calls, by path and method. */
const ENDPOINTS = {
  '/accounts': ['get'],
  '/user/tokens/verify': ['get'],
  [`${account}/tokens/verify`]: ['get'],
  // Workers scripts, versions and deployments.
  [`${account}/workers/scripts`]: ['get'],
  [script]: ['get', 'put', 'delete'],
  [`${script}/settings`]: ['get', 'patch'],
  [`${script}/script-settings`]: ['get', 'patch'],
  [`${script}/versions`]: ['get', 'post'],
  [`${script}/versions/{version_id}`]: ['get'],
  [`${script}/deployments`]: ['get', 'post'],
  [`${script}/secrets`]: ['get', 'put'],
  [`${script}/secrets/{secret_name}`]: ['get', 'delete'],
  [`${script}/schedules`]: ['get', 'put'],
  [`${script}/subdomain`]: ['get', 'post'],
  [`${script}/tails`]: ['post'],
  [`${script}/tails/{id}`]: ['delete'],
  [`${script}/assets-upload-session`]: ['post'],
  [`${account}/workers/assets/upload`]: ['post'],
  [worker]: ['get'],
  [`${worker}/versions`]: ['get', 'post'],
  [`${worker}/versions/{version_id}`]: ['get'],
  [`${worker}/previews`]: ['get', 'post'],
  [`${worker}/previews/{preview_id}`]: ['get', 'delete'],
  [`${worker}/previews/{preview_id}/deployments`]: ['post'],
  [`${account}/workers/subdomain`]: ['get'],
  [`${account}/workers/domains`]: ['get', 'put'],
  [`${account}/workers/domains/{domain_id}`]: ['delete'],
  // Workers for Platforms.
  [`${account}/workers/dispatch/namespaces`]: ['get', 'post'],
  [`${account}/workers/dispatch/namespaces/{dispatch_namespace}`]: ['delete'],
  [`${account}/workers/dispatch/namespaces/{dispatch_namespace}/scripts`]: ['get'],
  [dispatchScript]: ['get', 'put', 'delete'],
  [`${dispatchScript}/assets-upload-session`]: ['post'],
  [`${dispatchScript}/bindings`]: ['get'],
  [`${dispatchScript}/settings`]: ['get', 'patch'],
  [`${dispatchScript}/secrets`]: ['get', 'put'],
  [`${dispatchScript}/secrets/{secret_name}`]: ['delete'],
  // Storage and messaging.
  [`${account}/d1/database`]: ['get', 'post'],
  [`${account}/d1/database/{database_id}`]: ['get', 'put', 'delete'],
  [`${account}/d1/database/{database_id}/query`]: ['post'],
  [`${account}/d1/database/{database_id}/import`]: ['post'],
  [`${account}/d1/database/{database_id}/time_travel/bookmark`]: ['get'],
  [`${account}/d1/database/{database_id}/time_travel/restore`]: ['post'],
  [`${account}/storage/kv/namespaces`]: ['get', 'post'],
  [`${account}/storage/kv/namespaces/{namespace_id}`]: ['delete'],
  [`${account}/r2/buckets`]: ['get', 'post'],
  [`${account}/r2/buckets/{bucket_name}`]: ['get', 'delete'],
  [`${account}/queues`]: ['get', 'post'],
  [`${account}/queues/{queue_id}`]: ['get', 'delete'],
  [`${account}/queues/{queue_id}/consumers`]: ['get', 'post'],
  [`${account}/queues/{queue_id}/consumers/{consumer_id}`]: ['put', 'delete'],
  [`${account}/hyperdrive/configs`]: ['get', 'post'],
  [`${account}/hyperdrive/configs/{hyperdrive_id}`]: ['get', 'put', 'patch', 'delete'],
  [`${account}/workflows`]: ['get'],
  [`${account}/workflows/{workflow_name}`]: ['get', 'put'],
  [`${account}/flagship/apps`]: ['get', 'post'],
  [`${account}/flagship/apps/{app_id}`]: ['get', 'delete'],
  [`${account}/flagship/apps/{app_id}/flags/{flag_key}`]: ['get', 'put'],
  // Containers.
  [`${account}/containers/applications`]: ['get', 'post'],
  [`${account}/containers/applications/{application_id}`]: ['get', 'patch', 'delete'],
  [`${account}/containers/image-preparations`]: ['post'],
  [`${account}/containers/registries/{domain}/credentials`]: ['post'],
  // Email.
  [`${account}/email/routing/addresses`]: ['get', 'post'],
  [`${account}/email/routing/addresses/{destination_address_identifier}`]: ['get', 'delete'],
  [`${zone}/email/routing`]: ['get'],
  [`${zone}/email/routing/enable`]: ['post'],
  [`${zone}/email/routing/dns`]: ['get', 'post'],
  [`${zone}/email/routing/rules`]: ['get', 'post'],
  [`${zone}/email/routing/rules/{rule_identifier}`]: ['put', 'delete'],
  [`${zone}/email/routing/rules/catch_all`]: ['get', 'put'],
  [`${zone}/email/sending/subdomains`]: ['get', 'post'],
  // Zones, DNS and routes.
  '/zones': ['get', 'post'],
  [zone]: ['get'],
  [`${zone}/dns_records`]: ['get', 'post'],
  [`${zone}/workers/routes`]: ['get', 'post'],
  [`${zone}/workers/routes/{route_id}`]: ['delete'],
  [`${zone}/purge_cache`]: ['post'],
  [`${zone}/custom_hostnames`]: ['get', 'post'],
  [`${zone}/custom_hostnames/{custom_hostname_id}`]: ['get', 'patch', 'delete'],
};

/**
 * Schemas that refer to themselves through their own alias, which TypeScript rejects in a type
 * literal (TS2502). They are left as `unknown`; callers parse what they read.
 */
const OPAQUE_SCHEMAS = ['flagship_JsonValue'];

const METHODS = new Set(['get', 'put', 'post', 'delete', 'patch', 'head', 'options']);

const output = join(
  import.meta.dirname,
  '..',
  'src',
  'api',
  '__generated__',
  'cloudflare-openapi.ts',
);

/**
 * @typedef {{
 *   openapi: string;
 *   info: { title: string; version: string };
 *   paths: Record<string, Record<string, any>>;
 *   components: Record<string, Record<string, unknown>>;
 * }} OpenApiDocument
 */

/** @returns {Promise<OpenApiDocument>} */
async function readSpec(localPath) {
  if (localPath) {
    return /** @type {OpenApiDocument} */ (JSON.parse(readFileSync(localPath, 'utf8')));
  }
  const response = await fetch(SPEC_URL);
  if (!response.ok) {
    throw new Error(`Could not download ${SPEC_URL}: HTTP ${response.status}`);
  }
  return /** @type {OpenApiDocument} */ (JSON.parse(await response.text()));
}

/** Follow every `$ref` reachable from `value`, adding `#/components/<kind>/<name>` keys to `seen`. */
function collectRefs(spec, value, seen) {
  const pending = [value];
  while (pending.length > 0) {
    const current = pending.pop();
    if (Array.isArray(current)) {
      pending.push(...current);
      continue;
    }
    if (!current || typeof current !== 'object') {
      continue;
    }
    for (const [key, child] of Object.entries(current)) {
      if (key === '$ref' && typeof child === 'string') {
        if (!child.startsWith('#/components/')) {
          throw new Error(`Unsupported reference ${child}`);
        }
        if (!seen.has(child)) {
          seen.add(child);
          const [, , kind, name] = child.split('/');
          const target = spec.components?.[kind]?.[name];
          if (target === undefined) {
            throw new Error(`Dangling reference ${child}`);
          }
          pending.push(target);
        }
      } else {
        pending.push(child);
      }
    }
  }
}

function trimSpec(spec) {
  const paths = {};
  const missing = [];
  for (const [path, methods] of Object.entries(ENDPOINTS)) {
    const item = spec.paths[path];
    if (!item) {
      missing.push(path);
      continue;
    }
    const kept = {};
    for (const [key, value] of Object.entries(item)) {
      if (!METHODS.has(key)) {
        kept[key] = value;
      } else if (methods.includes(key)) {
        // Cloudflare's schema carries per-operation extensions that the types don't need.
        const {
          'x-api-token-group': _group,
          'x-cfPermissionsRequired': _permissions,
          ...operation
        } = value;
        kept[key] = operation;
      }
    }
    for (const method of methods) {
      if (!kept[method]) {
        missing.push(`${method.toUpperCase()} ${path}`);
      }
    }
    paths[path] = kept;
  }
  if (missing.length > 0) {
    throw new Error(`The pinned schema has no operation for:\n  ${missing.join('\n  ')}`);
  }
  /** @type {Set<string>} */
  const seen = new Set();
  collectRefs(spec, paths, seen);
  for (const name of OPAQUE_SCHEMAS) {
    if (spec.components.schemas[name] === undefined) {
      throw new Error(`OPAQUE_SCHEMAS names ${name}, which the pinned schema does not have`);
    }
    spec.components.schemas[name] = { description: 'Any JSON value.' };
  }
  const components = {};
  for (const ref of [...seen].sort((left, right) => left.localeCompare(right))) {
    const [, , kind, name] = ref.split('/');
    components[kind] ??= {};
    components[kind][name] = spec.components[kind][name];
  }
  return {
    openapi: spec.openapi,
    info: { title: spec.info.title, version: spec.info.version },
    paths,
    components,
  };
}

const { values } = parseArgs({ options: { spec: { type: 'string' } } });
const trimmed = trimSpec(await readSpec(values.spec));
const ast = await openapiTS(trimmed, { alphabetize: true, exportType: true });
let componentCount = 0;
for (const kind of Object.values(trimmed.components)) {
  componentCount += Object.keys(kind).length;
}
mkdirSync(dirname(output), { recursive: true });
writeFileSync(
  output,
  [
    '// Generated by packages/deploy-cloudflare/scripts/generate-api-types.mjs. Do not edit.',
    `// Source: github.com/cloudflare/api-schemas@${SPEC_COMMIT} (openapi.json),`,
    `// trimmed to ${Object.keys(trimmed.paths).length} paths and ${componentCount} components.`,
    '',
    astToString(ast),
  ].join('\n'),
);
console.log(`Wrote ${output}`);
