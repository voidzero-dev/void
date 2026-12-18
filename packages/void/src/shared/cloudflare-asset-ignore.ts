import { readFileSync } from 'node:fs';
import ignore from 'ignore';
import { join } from 'pathslash';

/**
 * Files that are never public assets, so no deploy uploads them, whatever `.assetsignore` says.
 * `.git` holds the repository's history and remotes, enough to rebuild the source. `.env*`
 * covers Vite's `.env` files and direnv's `.envrc`, and `.dev.vars` files hold Wrangler's local
 * secrets. `.npmrc`, `.yarnrc` and `.yarnrc.yml` can hold registry tokens.
 */
export const PRIVATE_PROJECT_FILES: ReadonlyArray<string> = [
  '.git',
  '.env*',
  '.dev.vars',
  '.dev.vars.*',
  '.npmrc',
  '.yarnrc',
  '.yarnrc.yml',
];

const privateProjectMatcher = ignore().add(PRIVATE_PROJECT_FILES);

/** Whether a slash-separated path relative to an asset directory is a private project file. */
export function isPrivateProjectFile(relativePath: string): boolean {
  return privateProjectMatcher.ignores(relativePath);
}

/**
 * Paths a deploy omits from its asset upload: private project files, Cloudflare's routing files,
 * OS metadata, `extraPatterns` and the patterns in the directory's `.assetsignore`.
 *
 * `keepRoutingFiles` keeps the root `_headers` and `_redirects` unless `.assetsignore` lists
 * them, for an uploader that reads them from the assets, as cf does for a framework build.
 */
export function cloudflareAssetIgnore(
  directory: string,
  options: { extraPatterns?: ReadonlyArray<string>; keepRoutingFiles?: boolean } = {},
): ignore.Ignore {
  const ignored = ignore().add(['.DS_Store', ...(options.extraPatterns ?? [])]);
  const ignorePath = join(directory, '.assetsignore');
  try {
    ignored.add(readFileSync(ignorePath, 'utf8'));
  } catch (cause) {
    if (!(cause instanceof Error && 'code' in cause && cause.code === 'ENOENT')) {
      throw cause;
    }
  }
  // Added after .assetsignore, so its negations can't bring these back.
  ignored.add([
    '/.assetsignore',
    ...(options.keepRoutingFiles ? [] : ['/_headers', '/_redirects']),
    ...PRIVATE_PROJECT_FILES,
  ]);
  return ignored;
}
