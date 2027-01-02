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
