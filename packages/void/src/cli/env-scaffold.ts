/**
 * During `void init`, scaffold an environment schema for the keys in a
 * project's existing `.env`. Use the default `string()` helper unless the value is a boolean,
 * URL, or small integer. Everything else stays a string and carries a
 * one-line banner nudging the user to tighten the schema.
 *
 * This is a best-effort DX sweetener, not a correctness boundary — a
 * wrong guess only costs the user a single-line edit.
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'pathslash';
import { readProjectPaths } from '../project-paths.ts';
import { parseDotenvFile } from '../shared/dotenv.ts';
import { readPackageJson } from '../shared/package-json.ts';

export type InferredHelper = 'string' | 'number' | 'boolean' | 'url';

export type InferredEntry = {
  key: string;
  helper: InferredHelper;
};

const BOOLEAN_LITERAL = /^(true|false)$/i;
const HTTP_URL = /^https?:\/\/\S+$/;
// Plain integer, reasonable port/size range, no leading zero unless value is 0.
// Deliberately strict: phone numbers, Stripe IDs, and timestamps all look
// numeric but users read them as strings.
const SMALL_INTEGER = /^(?:0|[1-9]\d{0,4})$/;

/**
 * Classify a single `.env` value into the Void built-in helper to use.
 * Returns `'string'` whenever inference is ambiguous — the comment in the
 * scaffolded file asks the user to tighten any wrong guesses.
 */
export function inferHelperForValue(value: string | undefined): InferredHelper {
  if (!value) {
    return 'string';
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return 'string';
  }
  if (BOOLEAN_LITERAL.test(trimmed)) {
    return 'boolean';
  }
  if (HTTP_URL.test(trimmed)) {
    return 'url';
  }
  if (SMALL_INTEGER.test(trimmed)) {
    return 'number';
  }
  return 'string';
}

/** Collect the inferred entries from the local `.env`, sorted by key. */
export function collectInferredEntries(root: string): Array<InferredEntry> {
  const values = parseDotenvFile(join(root, '.env'));
  return Object.keys(values)
    .sort((a, b) => a.localeCompare(b))
    .map((key) => ({ key, helper: inferHelperForValue(values[key]) }));
}

/**
 * Render the scaffolded schema. The imports are pulled in lazily
 * so only helpers we reference appear in the import statement.
 */
export function renderEnvTs(entries: Array<InferredEntry>): string {
  if (entries.length === 0) {
    return [
      `import { defineEnv } from 'void/env';`,
      ``,
      `// Define your environment variables here. See https://void.cloud/guide/env-vars`,
      `export default defineEnv({});`,
      ``,
    ].join('\n');
  }

  const helpers = new Set<InferredHelper>(['string']);
  for (const e of entries) {
    helpers.add(e.helper);
  }
  const importList = (['string', 'number', 'boolean', 'url'] as const).filter((h) =>
    helpers.has(h),
  );

  const lines: Array<string> = [];
  lines.push(
    `import { defineEnv, ${importList.join(', ')} } from 'void/env';`,
    '',
    `// Scaffolded from .env. Inference is conservative — review each`,
    `// entry and tighten types as needed (e.g. oneOf([...]), url(), .optional(),`,
    `// .default(value), or a Standard Schema validator from valibot/zod/arktype).`,
    `export default defineEnv({`,
  );
  for (const entry of entries) {
    lines.push(`  ${entry.key}: ${entry.helper}(),`);
  }
  lines.push(`});`, '');
  return lines.join('\n');
}

export type ScaffoldResult = {
  /** Path written (absolute), or `null` if nothing was written. */
  written: string | null;
  /** Reason we skipped, when `written` is null. */
  skipReason?: 'env-ts-exists' | 'no-dotenv-files';
  entries: Array<InferredEntry>;
};

/**
 * Scaffold a schema from `.env` when the project does not already have one.
 */
export function maybeScaffoldEnvTs(root: string): ScaffoldResult {
  const commonJs = readPackageJson(root)?.type === 'commonjs';
  const { sourceDir, sourceRoot, envFileCandidates } = readProjectPaths(root);
  const hasSchema = envFileCandidates.some(
    (file) => existsSync(file) || (sourceDir !== '' && existsSync(join(root, basename(file)))),
  );
  if (hasSchema) {
    return { written: null, skipReason: 'env-ts-exists', entries: [] };
  }

  if (!existsSync(join(root, '.env'))) {
    return { written: null, skipReason: 'no-dotenv-files', entries: [] };
  }

  const entries = collectInferredEntries(root);
  const target = join(sourceRoot, commonJs ? 'env.mts' : 'env.ts');
  if (sourceDir) {
    mkdirSync(sourceRoot, { recursive: true });
  }
  writeFileSync(target, renderEnvTs(entries));
  return { written: target, entries };
}
