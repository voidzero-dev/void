import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { isRecord } from '@void/deploy-core';
import type { AssetConfig, HeaderRule, RedirectRule } from '@void/deploy-core';
import { createScanner, parse, parseTree, SyntaxKind } from 'jsonc-parser';
import type { Node, ParseError } from 'jsonc-parser';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'pathslash';
import type { PlatformPath } from 'pathslash';
import { setJsoncValue } from './config.ts';
import { workflowExports } from './workflows.ts';

export type CloudflareStaticDeployConfig = Readonly<{
  configPath: string;
  name: string;
  accountId: string;
  main: string;
  assetsDirectory: string;
  compatibilityDate: string;
  assetConfig: AssetConfig;
}>;

/** Generate the deterministic thin Worker entry bundled by Wrangler. */
export function renderCloudflareStaticEntry(options: {
  runtimeImport?: string;
  alwaysUseHttps?: boolean;
  headerRules?: ReadonlyArray<HeaderRule>;
  redirectRules?: ReadonlyArray<RedirectRule>;
  fallbackRules?: ReadonlyArray<RedirectRule>;
  versionMetadataBinding?: string;
}): string {
  const config = JSON.stringify({
    ...(options.alwaysUseHttps !== undefined ? { alwaysUseHttps: options.alwaysUseHttps } : {}),
    ...(options.headerRules?.length ? { headerRules: options.headerRules } : {}),
    ...(options.redirectRules?.length ? { redirectRules: options.redirectRules } : {}),
    ...(options.fallbackRules?.length ? { fallbackRules: options.fallbackRules } : {}),
    ...(options.versionMetadataBinding
      ? { versionMetadataBinding: options.versionMetadataBinding }
      : {}),
  });
  return [
    `import { createStaticEdgeHandler } from ${JSON.stringify(options.runtimeImport ?? '@void/edge')};`,
    `export default createStaticEdgeHandler(${config});`,
    '',
  ].join('\n');
}

/**
 * Whether `path` is `directory` or below it. A `relative()` result that is still absolute means
 * the paths share no root, such as two Windows drives, so the path is outside.
 */
export function isPathInside(
  directory: string,
  path: string,
  paths: Pick<PlatformPath, 'isAbsolute' | 'relative'> = { isAbsolute, relative },
): boolean {
  const fromDirectory = paths.relative(directory, path);
  return (
    fromDirectory === '' ||
    (!paths.isAbsolute(fromDirectory) && fromDirectory !== '..' && !fromDirectory.startsWith('../'))
  );
}

/** Resolve symlinks and, on case-insensitive filesystems, the on-disk spelling. */
function realPath(path: string): string {
  return resolve(realpathSync.native(path));
}

/**
 * Copy around `excluded`, which lies inside `source`. `cpSync` refuses to copy a directory into
 * its own subdirectory, so only the folders leading to `excluded` are walked here.
 */
function copyDirectoryExcept(
  source: string,
  destination: string,
  excluded: string,
  filter: (path: string) => boolean,
): void {
  mkdirSync(destination, { recursive: true });
  for (const name of readdirSync(source)) {
    const from = join(source, name);
    if (from === excluded) {
      continue;
    }
    if (isPathInside(from, excluded)) {
      copyDirectoryExcept(from, join(destination, name), excluded, filter);
    } else {
      cpSync(from, join(destination, name), { recursive: true, filter });
    }
  }
}

/**
 * Copy static assets into Void's deploy area without Cloudflare's reserved routing files.
 *
 * Void has already compiled the root `_headers` and `_redirects` files into the thin edge
 * Worker. Wrangler parses those files independently of `.assetsignore`, so uploading the source
 * directory would apply every rule twice and can reject valid Void fallbacks as redirect loops.
 * `headers` becomes the staged `_headers` for rules Cloudflare applies to asset responses itself.
 */
export function stageCloudflareStaticAssets(options: {
  sourceDirectory: string;
  destinationDirectory: string;
  headers?: string;
}): void {
  // Both overlap checks compare real paths, so symlinks, case-insensitive spellings and
  // aliases such as /var and /private/var can't hide one directory inside the other.
  // `rmSync` removes a symlinked destination without following it, so only the link's own
  // location is replaced then; otherwise the destination itself is resolved when it exists.
  const requestedDestination = resolve(options.destinationDirectory);
  mkdirSync(dirname(requestedDestination), { recursive: true });
  const destinationEntry = lstatSync(requestedDestination, { throwIfNoEntry: false });
  const destinationDirectory =
    destinationEntry && !destinationEntry.isSymbolicLink()
      ? realPath(requestedDestination)
      : join(realPath(dirname(requestedDestination)), basename(requestedDestination));
  const sourceDirectory = realPath(options.sourceDirectory);
  if (isPathInside(destinationDirectory, sourceDirectory)) {
    throw new Error(
      `deploy: static output directory "${resolve(options.sourceDirectory)}" is inside the ` +
        `staging directory "${requestedDestination}", which every deploy replaces. ` +
        'Build the static output outside it.',
    );
  }

  const reserved = new Set([
    join(sourceDirectory, '_headers'),
    join(sourceDirectory, '_redirects'),
  ]);
  const filter = (path: string): boolean => !reserved.has(resolve(path));

  rmSync(destinationDirectory, { recursive: true, force: true });
  // A source that contains the staging directory, such as `void deploy --dir .`, is copied
  // without the staging directory itself.
  if (isPathInside(sourceDirectory, destinationDirectory)) {
    copyDirectoryExcept(sourceDirectory, destinationDirectory, destinationDirectory, filter);
  } else {
    cpSync(sourceDirectory, destinationDirectory, { recursive: true, filter });
  }
  if (options.headers !== undefined) {
    writeFileSync(join(destinationDirectory, '_headers'), options.headers);
  }
}

/**
 * Persist the mutable Cloudflare target state without replacing comments,
 * Durable Object migrations, resource ids, or unrelated user configuration.
 */
export function writeCloudflareStaticDeployConfig(options: CloudflareStaticDeployConfig): boolean {
  const initial = existsSync(options.configPath)
    ? readFileSync(options.configPath, 'utf8')
    : '{}\n';
  const hasBom = initial.startsWith('\uFEFF');
  const source = hasBom ? initial.slice(1) : initial;
  const original = readValidStaticConfig(source, options.configPath);
  const originalComments = extractCommentTokens(source);
  let content = source;
  const upsert = (path: Array<string>, value: unknown): void => {
    content = setJsoncValue(content, path, value);
  };

  upsert(['name'], options.name);
  upsert(['account_id'], options.accountId);
  upsert(['main'], options.main);
  upsert(['compatibility_date'], options.compatibilityDate);
  upsert(['no_bundle'], false);
  upsert(['assets', 'directory'], options.assetsDirectory);
  upsert(['assets', 'binding'], 'ASSETS');
  upsert(['assets', 'run_worker_first'], options.assetConfig.run_worker_first ?? true);
  upsert(['assets', 'not_found_handling'], options.assetConfig.not_found_handling ?? 'none');
  upsert(['assets', 'html_handling'], options.assetConfig.html_handling ?? 'auto-trailing-slash');
  // The generated static entry only exports a fetch handler. Keep Durable Object migration
  // history, which Cloudflare treats as append-only, but detach every configuration surface that
  // would require an application-worker export or event handler.
  upsert(['durable_objects', 'bindings'], []);
  upsert(['queues', 'producers'], []);
  upsert(['queues', 'consumers'], []);
  upsert(['triggers', 'crons'], []);
  upsert(['containers'], []);
  upsert(['workflows'], []);
  for (const name of Object.keys(workflowExports(original.exports))) {
    upsert(['exports', name], undefined);
  }

  readValidStaticConfig(content, options.configPath);
  const droppedComment = findDroppedComment(originalComments, extractCommentTokens(content));
  if (droppedComment !== undefined) {
    throw new Error(
      `deploy: cannot update "${options.configPath}" without dropping comment ${JSON.stringify(droppedComment)}. ` +
        'Move comments out of worker-only configuration and retry.',
    );
  }

  const finalContent = hasBom ? `\uFEFF${content}` : content;

  if (finalContent !== initial) {
    writeFileSync(options.configPath, finalContent);
    return true;
  }
  return false;
}

function readValidStaticConfig(text: string, configPath: string): Record<string, unknown> {
  const errors: Array<ParseError> = [];
  const parsed: unknown = parse(text, errors, { allowTrailingComma: true });
  const root = parseTree(text, undefined, { allowTrailingComma: true });
  if (errors.length > 0 || !root || !isRecord(parsed)) {
    throw new Error(
      `deploy: cannot update "${configPath}" — it is not valid JSON/JSONC. Fix the file and retry.`,
    );
  }
  const walk = (node: Node): void => {
    if (node.type === 'object' && node.children) {
      const seen = new Set<string>();
      for (const property of node.children) {
        const key: unknown = property.children?.[0]?.value;
        if (typeof key !== 'string') {
          continue;
        }
        if (seen.has(key)) {
          throw new Error(
            `deploy: cannot update "${configPath}" — duplicate key ${JSON.stringify(key)}. ` +
              'Wrangler reads the last duplicate while JSONC edits update the first. Remove the duplicate and retry.',
          );
        }
        seen.add(key);
      }
    }
    node.children?.forEach(walk);
  };
  walk(root);
  return parsed;
}

function extractCommentTokens(text: string): Array<string> {
  const scanner = createScanner(text, false);
  const comments: Array<string> = [];
  for (let kind = scanner.scan(); kind !== SyntaxKind.EOF; kind = scanner.scan()) {
    if (kind === SyntaxKind.LineCommentTrivia || kind === SyntaxKind.BlockCommentTrivia) {
      const offset = scanner.getTokenOffset();
      comments.push(text.slice(offset, offset + scanner.getTokenLength()));
    }
  }
  return comments;
}

function findDroppedComment(before: Array<string>, after: Array<string>): string | undefined {
  const counts = new Map<string, number>();
  for (const token of after) {
    counts.set(token, (counts.get(token) ?? 0) + 1);
  }
  for (const token of before) {
    const remaining = counts.get(token) ?? 0;
    if (remaining === 0) {
      return token;
    }
    counts.set(token, remaining - 1);
  }
  return undefined;
}
