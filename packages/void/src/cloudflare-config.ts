import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { isRecord } from '@void/deploy-core';
import { join } from 'pathslash';
import { parseJsoncObject } from './cli/generated-wrangler-config.ts';
import { withPipelineStreams } from './cli/pipeline-streams.ts';
import { TYPED_CONFIG_FILE } from './config-loader.ts';
import { readConfig } from './config.ts';
import { writeFileAtomic } from './shared/atomic-write.ts';
import { ensureGitignoreLines } from './shared/gitignore.ts';
import { WRANGLER_JSON_FILES } from './shared/wrangler-config-files.ts';

export const MATERIALIZED_CLOUDFLARE_FILE = '.void-wrangler.jsonc';
export const VOID_LOCK_FILE = 'void.lock.json';
const PREVIEW_POINTER_FILE = 'preview-deploy-config.json';

/** Add the generated Cloudflare config to `.gitignore` unless a line already ignores it. */
export function ignoreMaterializedCloudflareConfig(root: string): void {
  ensureGitignoreLines(root, [MATERIALIZED_CLOUDFLARE_FILE], {
    [MATERIALIZED_CLOUDFLARE_FILE]: [`/${MATERIALIZED_CLOUDFLARE_FILE}`],
  });
}

type JsonObject = Record<string, unknown>;
export type CloudflareState = {
  version: 1;
  source: JsonObject;
  resolved: JsonObject;
  text: string;
  /** Flags added by the framework compatibility sync, so they can be removed later. */
  frameworkCompatibilityFlags?: Array<string>;
};

function arrayIdentity(value: unknown): string {
  if (isRecord(value)) {
    for (const key of ['binding', 'name', 'tag', 'class_name', 'pattern', 'route']) {
      if (typeof value[key] === 'string') {
        return `${key}:${value[key]}`;
      }
    }
  }
  return JSON.stringify(value) ?? String(value);
}

/** Keep authored values authoritative while retaining fields produced by Void. */
// oxlint-disable-next-line quality/no-unknown-returns -- Merge config inputs without assuming a schema for authored values.
function mergeConfig(previous: unknown, resolved: unknown, authored: unknown): unknown {
  if (isDeepStrictEqual(previous, authored)) {
    return resolved;
  }
  if (Array.isArray(previous) && Array.isArray(resolved) && Array.isArray(authored)) {
    const previousByIdentity = new Map(previous.map((item) => [arrayIdentity(item), item]));
    const resolvedByIdentity = new Map(resolved.map((item) => [arrayIdentity(item), item]));
    const authoredIdentities = new Set(authored.map(arrayIdentity));
    // oxlint-disable-next-line quality/no-known-value-widening -- The recursive merge also returns arbitrary authored and resolved values.
    return [
      ...authored.map((item: unknown) => {
        const identity = arrayIdentity(item);
        return previousByIdentity.has(identity) && resolvedByIdentity.has(identity)
          ? mergeConfig(previousByIdentity.get(identity), resolvedByIdentity.get(identity), item)
          : item;
      }),
      ...(resolved as Array<unknown>).filter((item) => {
        const identity = arrayIdentity(item);
        return !previousByIdentity.has(identity) && !authoredIdentities.has(identity);
      }),
    ];
  }
  if (isRecord(previous) && isRecord(resolved) && isRecord(authored)) {
    const result: JsonObject = {};
    for (const key of new Set([
      ...Object.keys(previous),
      ...Object.keys(resolved),
      ...Object.keys(authored),
    ])) {
      if (!(key in authored)) {
        if (!(key in previous) && key in resolved) {
          Object.defineProperty(result, key, {
            value: resolved[key],
            enumerable: true,
            writable: true,
            configurable: true,
          });
        }
        continue;
      }
      const value = mergeConfig(previous[key], resolved[key], authored[key]);
      Object.defineProperty(result, key, {
        value,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    // oxlint-disable-next-line quality/no-known-value-widening -- The recursive merge also returns arbitrary authored and resolved values.
    return result;
  }
  return authored;
}

function parseCloudflareText(text: string, path: string): JsonObject {
  const value = parseJsoncObject(text);
  if (!value) {
    throw new Error(`config: ${path} must contain a valid JSON/JSONC object.`);
  }
  return value;
}

function readState(root: string): CloudflareState | undefined {
  const path = join(root, VOID_LOCK_FILE);
  if (!existsSync(path)) {
    return undefined;
  }
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw new Error(`config: Invalid ${VOID_LOCK_FILE}. Fix or restore it before continuing.`);
  }
  if (
    !isRecord(value) ||
    value.version !== 1 ||
    !isRecord(value.source) ||
    !isRecord(value.resolved) ||
    typeof value.text !== 'string' ||
    (value.frameworkCompatibilityFlags !== undefined &&
      (!Array.isArray(value.frameworkCompatibilityFlags) ||
        !value.frameworkCompatibilityFlags.every(
          (flag): flag is string => typeof flag === 'string',
        )))
  ) {
    throw new Error(`config: Invalid ${VOID_LOCK_FILE}. Fix or restore it before continuing.`);
  }
  const state = value as CloudflareState;
  if (!isDeepStrictEqual(parseCloudflareText(state.text, VOID_LOCK_FILE), state.resolved)) {
    // `resolved` is the editable checked-in state. Rebuild the materialized text after an edit.
    state.text = `${provenance(state.text)}${JSON.stringify(state.resolved, null, 2)}\n`;
  }
  return state;
}

export function readCloudflareConfigState(root: string): CloudflareState | undefined {
  return readState(root);
}

/** Record the flags the framework compatibility sync contributed. */
export function writeCloudflareFrameworkCompatibilityFlags(
  root: string,
  flags: Array<string>,
): void {
  const state = readState(root);
  if (!state) {
    return;
  }
  const next = flags.length > 0 ? flags : undefined;
  if (isDeepStrictEqual(state.frameworkCompatibilityFlags, next)) {
    return;
  }
  const nextState: CloudflareState =
    next === undefined
      ? { version: state.version, source: state.source, resolved: state.resolved, text: state.text }
      : { ...state, frameworkCompatibilityFlags: next };
  writeState(root, nextState);
}

function writeState(root: string, state: CloudflareState): void {
  const path = join(root, VOID_LOCK_FILE);
  const content = `${JSON.stringify(state, null, 2)}\n`;
  if (existsSync(path)) {
    try {
      if (isDeepStrictEqual(JSON.parse(readFileSync(path, 'utf8')), state)) {
        return;
      }
    } catch {
      // Replace an invalid lock only after the caller has validated its state.
    }
  }
  writeFileAtomic(path, content);
}

/** Keep Vite preview usable without leaving Wrangler's implicit deploy pointer after a build. */
export function stashCloudflareDeployPointer(root: string): void {
  const pointer = join(root, '.wrangler', 'deploy', 'config.json');
  if (!existsSync(pointer)) {
    return;
  }
  const directory = join(root, '.void');
  mkdirSync(directory, { recursive: true });
  writeFileAtomic(join(directory, PREVIEW_POINTER_FILE), readFileSync(pointer, 'utf8'));
  rmSync(pointer, { force: true });
}

export function restoreCloudflarePreviewPointer(root: string): boolean {
  const saved = join(root, '.void', PREVIEW_POINTER_FILE);
  if (!existsSync(saved)) {
    return false;
  }
  const directory = join(root, '.wrangler', 'deploy');
  mkdirSync(directory, { recursive: true });
  writeFileAtomic(join(directory, 'config.json'), readFileSync(saved, 'utf8'));
  return true;
}

/** Preserve Void's JSONC provenance comments when authored settings change. */
function provenance(text: string): string {
  const lines = text.match(
    /^\s*\/\/ void:(?:managed-queues|published-traffic):v1:[A-Za-z0-9_-]+\s*$/gm,
  );
  return lines ? `${lines.join('\n')}\n` : '';
}

type TypedCloudflareConfig = {
  authored: JsonObject;
  state: CloudflareState | undefined;
  resolved: JsonObject;
  text: string;
};

/** Merge authored settings from void.config.ts with void.lock.json state. Writes nothing. */
function resolveTypedCloudflareConfig(root: string): TypedCloudflareConfig | null {
  if (!existsSync(join(root, TYPED_CONFIG_FILE))) {
    return null;
  }
  if (WRANGLER_JSON_FILES.some((name) => existsSync(join(root, name)))) {
    throw new Error(
      'config: Run `void migrate` to move the root Wrangler config into void.config.ts.',
    );
  }
  const authored = (readConfig(root).cloudflare ?? {}) as JsonObject;
  const state = readState(root);
  const resolved = withPipelineStreams(
    (state ? mergeConfig(state.source, state.resolved, authored) : authored) as JsonObject,
  );
  const text =
    state &&
    isDeepStrictEqual(resolved, state.resolved) &&
    isDeepStrictEqual(authored, state.source)
      ? state.text
      : `${provenance(state?.text ?? '')}${JSON.stringify(resolved, null, 2)}\n`;
  return { authored, state, resolved, text };
}

function rootWranglerConfigPath(root: string): string {
  for (const name of WRANGLER_JSON_FILES) {
    if (existsSync(join(root, name))) {
      return join(root, name);
    }
  }
  return join(root, 'wrangler.jsonc');
}

/**
 * Read the Cloudflare settings without materializing the generated file. Returns null when
 * an untyped project has no readable root Wrangler config.
 */
export function readCloudflareConfig(root: string): JsonObject | null {
  const typed = resolveTypedCloudflareConfig(root);
  if (typed) {
    return typed.resolved;
  }
  const path = rootWranglerConfigPath(root);
  if (!existsSync(path)) {
    return null;
  }
  try {
    return parseJsoncObject(readFileSync(path, 'utf8')) ?? null;
  } catch {
    return null;
  }
}

/** Resolve the config file passed to Cloudflare tooling. Typed projects use a generated file. */
export function materializeCloudflareConfig(root: string): string {
  const typed = resolveTypedCloudflareConfig(root);
  if (!typed) {
    return rootWranglerConfigPath(root);
  }
  const { authored, state, resolved, text } = typed;
  const path = join(root, MATERIALIZED_CLOUDFLARE_FILE);
  if (!existsSync(path) || readFileSync(path, 'utf8') !== text) {
    writeFileAtomic(path, text);
  }
  if (state) {
    writeState(root, {
      version: 1,
      source: authored,
      resolved,
      text,
      ...(state.frameworkCompatibilityFlags !== undefined
        ? { frameworkCompatibilityFlags: state.frameworkCompatibilityFlags }
        : {}),
    });
  }
  return path;
}

/** Record Cloudflare settings written by Void so later builds reproduce them. */
export function persistCloudflareConfig(root: string): void {
  if (!existsSync(join(root, TYPED_CONFIG_FILE))) {
    return;
  }
  const path = join(root, MATERIALIZED_CLOUDFLARE_FILE);
  if (!existsSync(path)) {
    throw new Error(`config: Missing generated ${MATERIALIZED_CLOUDFLARE_FILE}.`);
  }
  const text = readFileSync(path, 'utf8');
  const resolved = parseCloudflareText(text, path);
  const authored = (readConfig(root).cloudflare ?? {}) as JsonObject;
  const unchanged = withPipelineStreams(authored);
  const existing = readState(root);
  if (
    existing ||
    !isDeepStrictEqual(resolved, unchanged) ||
    text !== `${JSON.stringify(unchanged, null, 2)}\n`
  ) {
    writeState(root, {
      version: 1,
      source: authored,
      resolved,
      text,
      ...(existing?.frameworkCompatibilityFlags !== undefined
        ? { frameworkCompatibilityFlags: existing.frameworkCompatibilityFlags }
        : {}),
    });
  }
}

/** Seed the checked-in lock from a root Wrangler file during migration. */
export function seedCloudflareConfig(root: string, source: JsonObject, text: string): void {
  const existing = readState(root);
  if (existing) {
    if (
      isDeepStrictEqual(existing.source, source) &&
      isDeepStrictEqual(existing.resolved, source)
    ) {
      return;
    }
    throw new Error(
      `migrate: ${VOID_LOCK_FILE} already exists with different settings. Resolve it before migrating.`,
    );
  }
  if (!isDeepStrictEqual(parseCloudflareText(text, MATERIALIZED_CLOUDFLARE_FILE), source)) {
    throw new Error('migrate: The Cloudflare config changed during migration. Retry.');
  }
  writeState(root, { version: 1, source, resolved: source, text });
}
