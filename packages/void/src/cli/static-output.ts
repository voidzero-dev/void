import { existsSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'pathslash';
import { isPathInside } from '../path-inside.ts';

/**
 * Resolve symlinks and, on case-insensitive filesystems, the on-disk spelling. Folders that don't
 * exist yet, such as output the build has not written, keep their spelling below the deepest
 * folder that does.
 */
function realPathThroughMissing(path: string): string {
  const missing: Array<string> = [];
  let existing = resolve(path);
  while (!existsSync(existing) && dirname(existing) !== existing) {
    missing.unshift(basename(existing));
    existing = dirname(existing);
  }
  return join(resolve(realpathSync.native(existing)), ...missing);
}

/**
 * Explain why a static output directory can't be deployed, or return null. Every static deploy,
 * managed or native, checks this before it builds or calls an account.
 *
 * Output that is or contains the project root would publish the project's source, package.json
 * and Void's local state in .void. Native staging replaces folders under `.void/deploy`, so
 * output there would be deleted before it is copied. Real paths keep symlinks, case-insensitive
 * spellings and aliases such as /var and /private/var from hiding an overlap.
 */
export function findStaticOutputProblem(root: string, outputDir: string): string | null {
  const output = realPathThroughMissing(outputDir);
  const project = realPathThroughMissing(root);
  if (output === project) {
    return (
      `deploy: the static site is the project root "${root}", so deploying it would publish ` +
      "the project's source, package.json and .void as public assets. Move the site's files " +
      'into a folder such as public/ and deploy with `void deploy --dir public`.'
    );
  }
  if (isPathInside(output, project)) {
    return (
      `deploy: static output directory "${outputDir}" contains the project "${root}", so ` +
      "deploying it would publish the project's source, package.json and .void as public " +
      'assets. Point --dir or inference.outputDir at the built static folder, such as dist.'
    );
  }
  const staging = join(root, '.void', 'deploy');
  const realStaging = realPathThroughMissing(staging);
  if (isPathInside(realStaging, output) || isPathInside(output, realStaging)) {
    return (
      `deploy: static output directory "${outputDir}" overlaps the staging directory ` +
      `"${staging}", which every deploy replaces. Point --dir or inference.outputDir at the ` +
      'built static folder, such as dist, outside .void.'
    );
  }
  return null;
}
