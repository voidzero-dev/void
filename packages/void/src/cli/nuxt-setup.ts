import { readdirSync } from 'node:fs';
import { dirname, join } from 'pathslash';
import { isSourceDirectory } from '../project/source-tree.ts';
import { getPackageDependencies, readPackageJson } from '../shared/package-json.ts';
import { isPlainObject } from '../shared/plain-object.ts';

/** The word of a script that runs the Nuxt CLI: by its name, by a path, or as a release for npx. */
const NUXT_CLI = /(?:^|[\\/])nux[ti](?:\.m?js)?(?:@\S+)?$/;
/**
 * The options that take the next word as their value, by the command of the Nuxt CLI that has them
 * (@nuxt/cli 4.2.0). The CLI reads the word after any other option as a directory, and so does
 * init: the value of an option that is not listed gets the manual step.
 */
const NUXT_VALUE_OPTIONS = new Map([
  ['analyze', ['--dotenv', '--logLevel', '--name']],
  ['build', ['--dotenv', '--envName', '--logLevel', '--profile']],
  [
    'dev',
    [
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
    ],
  ],
  ['generate', ['--dotenv', '--envName', '--logLevel', '--profile']],
  ['prepare', ['--dotenv', '--envName', '--logLevel']],
  ['preview', ['--dotenv', '--envName', '--host', '-h', '--logLevel', '--port', '-p']],
  ['start', ['--dotenv', '--envName', '--host', '-h', '--logLevel', '--port', '-p']],
  ['typecheck', ['--checker', '--dotenv', '--logLevel']],
]);

/** The spellings that the CLI reads an option by: `--https.cert`, `--httpsCert` and `--https-cert`. */
function spellings(option: string): Array<string> {
  const camel = option.replaceAll(/\.(\w)/g, (_, letter: string) => letter.toUpperCase());
  return [option, camel, camel.replaceAll(/[A-Z]+/g, (letters) => `-${letters.toLowerCase()}`)];
}

/** The commands of a script, which `&`, `|` and `;` separate outside of quotes. */
export function splitCommands(script: string): Array<string> {
  return script.match(/(?:"[^"]*"|'[^']*'|[^&|;])+/g) ?? [];
}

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
  return splitCommands(script).some((command) => {
    // Init reads a word in quotes, and no other shell syntax.
    const words = command
      .trim()
      .split(/\s+/)
      .map((word) => word.replace(/^(["'])(.*)\1$/, '$2'));
    const cli = words.findIndex((word) => NUXT_CLI.test(word));
    // The first word without a dash is the command of the CLI. A later one is a directory, unless
    // it is the value of the option before it. The CLI also reads an option as the value of the one
    // before it: `nuxt dev --host --port 3000` runs in the directory `3000`.
    let options: Array<string> | undefined;
    /** The CLI releases that read the word as the value of the option before it. */
    let value: 'all' | 'newer' | undefined;
    for (const word of cli < 0 ? [] : words.slice(cli + 1)) {
      const staticSite = build && (word === 'generate' || /^--prerender\b/.test(word));
      if (staticSite || /^(--(cwd|target|preset|extends)\b|-e)/.test(word)) {
        return true;
      }
      if (word.startsWith('--no-')) {
        // Releases from 3.33 look for the value past these options, and older ones do not.
        value &&= 'newer';
      } else if (word.startsWith('-')) {
        value = !value && options?.includes(word) ? 'all' : undefined;
      } else if (value === 'all') {
        value = undefined;
      } else if (options) {
        return true;
      } else {
        options = (NUXT_VALUE_OPTIONS.get(word) ?? []).flatMap(spellings);
      }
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
