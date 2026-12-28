import { join } from 'pathslash';
import { isPathInside, realPathThroughMissing } from '../path-inside.ts';
import { readBuildOutputDirs } from './build-output-dir.ts';
import type { StaticPreset } from './preset.ts';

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

/**
 * The folder to upload once the build is done. A Void app's Vite config can move it, so the folder
 * that was checked before the build may be another one.
 */
export function findBuiltStaticOutput(root: string, preset: StaticPreset): string {
  const outputDir = preset.isVoidBuild ? readBuildOutputDirs(root).clientDir : preset.outputDir;
  const problem = findStaticOutputProblem(root, outputDir);
  if (problem) {
    throw new Error(problem);
  }
  return outputDir;
}
