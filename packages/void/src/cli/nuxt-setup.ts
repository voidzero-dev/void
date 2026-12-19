import { readdirSync } from 'node:fs';
import { dirname, join } from 'pathslash';
import { isSourceDirectory } from '../project/source-tree.ts';
import { getPackageDependencies, readPackageJson } from '../shared/package-json.ts';
import { isPlainObject } from '../shared/plain-object.ts';

/** The word of a script that runs the Nuxt CLI: by its name, by a path, or as a release for npx. */
const NUXT_CLI = /(?:^|[\\/])nux[ti](?:\.m?js)?(?:@\S+)?$/;
/**
 * The options of the Nuxt CLI that take the next word as their value. The value of an option that
 * is not listed reads as a directory, and gets the manual step.
 */
const NUXT_VALUE_OPTIONS = new Set([
  '--checker',
  '--dotenv',
  '--envName',
  '--host',
  '-h',
  '--https.cert',
  '--https.domains',
  '--https.key',
  '--https.passphrase',
  '--https.pfx',
  '--https.validityDays',
  '--logLevel',
  '--open.url',
  '--port',
  '-p',
  '--profile',
  '--publicURL',
  '--sslCert',
  '--sslKey',
]);

/**
 * Whether a script runs Nuxt on another setup than the config in the project root gives it:
 * another root through a directory or `--cwd`, another deploy target through `--target`, its
 * alias `--preset` or the variable that names a preset, a layer through `--extends`, or another
 * compatibility date through its variable. The `build` script can also write a static site,
 * which has no Worker.
 */
function overridesNuxtSetup(script: string, build: boolean): boolean {
  if (/\b(NITRO_PRESET|SERVER_PRESET|COMPATIBILITY_DATE\w*)=/.test(script)) {
    return true;
  }
  return script.split(/&&|\|\||[;|&]/).some((command) => {
    // Init reads a word in quotes, and no other shell syntax.
    const words = command
      .trim()
      .split(/\s+/)
      .map((word) => word.replace(/^(["'])(.*)\1$/, '$2'));
    const cli = words.findIndex((word) => NUXT_CLI.test(word));
    // The first word without a dash is the command of the CLI. A later one is a directory, unless
    // it is the value of the option before it.
    let plain = 0;
    let value = false;
    for (const word of cli < 0 ? [] : words.slice(cli + 1)) {
      const directory = !word.startsWith('-') && !value && ++plain > 1;
      const staticSite = build && (word === 'generate' || /^--prerender\b/.test(word));
      if (directory || staticSite || /^(--(cwd|target|preset|extends)\b|-e)/.test(word)) {
        return true;
      }
      value = NUXT_VALUE_OPTIONS.has(word);
    }
    return false;
  });
}

/**
 * Whether Nuxt builds the app with Nitro 3, which reads other options: an app that depends on
 * `nitro`, or one that names no Nitro under a workspace root that depends on `nitro`. Nuxt finds
 * that root by workspace files, Git and lockfiles, so any folder above the app can be it.
 */
function buildsWithNitro3(root: string): boolean {
  for (let dir = root; ; dir = dirname(dir)) {
    const named = getPackageDependencies(readPackageJson(dir) ?? {});
    // An app that depends on Nitro 2 itself builds with it, whatever a folder above names.
    if ('nitro' in named || (dir === root && 'nitropack' in named)) {
      return 'nitro' in named;
    }
    if (dirname(dir) === dir) {
      return false;
    }
  }
}

/**
 * Whether init can tell from the project that the app runs on the Nuxt config in its root and no
 * other, for the deploy target of that config, and builds it with Nitro 2. Nuxt loads a layer,
 * with a config of its own, from each folder in `layers`.
 *
 * Init does not evaluate the config, and reads no `.nuxtrc`, environment file or Nuxt module.
 */
export function runsOnRootNuxtConfig(root: string): boolean {
  const scripts = readPackageJson(root)?.scripts;
  const otherSetup = Object.entries(isPlainObject(scripts) ? scripts : {}).some(
    ([name, script]) => typeof script === 'string' && overridesNuxtSetup(script, name === 'build'),
  );
  const layers = join(root, 'layers');
  const layered =
    isSourceDirectory(layers) &&
    readdirSync(layers, { withFileTypes: true }).some((entry) => !entry.isFile());
  return !otherSetup && !layered && !buildsWithNitro3(root);
}
