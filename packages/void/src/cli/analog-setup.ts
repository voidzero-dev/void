import { readdirSync } from 'node:fs';
import { join } from 'pathslash';
import { isSourceDirectory } from '../project/source-tree.ts';
import { readPackageJson } from '../shared/package-json.ts';
import { isPlainObject } from '../shared/plain-object.ts';

/**
 * The word of a script that runs the CLI of Vite or of Vite+: by its name, by a path, or as a
 * release for npx. Init reads the names of commands, files and variables in any case: macOS and
 * Windows run the CLI as `Vite` and read `Nitro.config.ts` as the config of Nitro, and Windows
 * reads a variable under any case.
 */
const VITE_CLI = /(?:^|[\\/])(vite|vp)(?:\.m?js)?(?:@\S+)?$/i;
/** The commands of the CLI that load the Vite config. `vite` reads any other word as a directory. */
const VITE_COMMANDS = new Set(['build', 'dev', 'optimize', 'preview', 'serve']);
/**
 * The options of those commands whose value leaves the app on the config in its root (Vite 8.4).
 * Init reads what any other option gets as a directory, as the CLI does for an option without a
 * value: the file of `--config` and the value of an option that is not listed get the manual step.
 */
const VITE_VALUE_OPTIONS = new Set([
  '--assetsDir',
  '--assetsInlineLimit',
  '--base',
  '--configLoader',
  '--debug',
  '--filter',
  '--host',
  '--logLevel',
  '--manifest',
  '--minify',
  '--mode',
  '--open',
  '--outDir',
  '--port',
  '--profile',
  '--sourcemap',
  '--ssr',
  '--ssrManifest',
  '--target',
  '-d',
  '-f',
  '-l',
  '-m',
]);

/**
 * Whether a script runs the app on another setup than the Vite config in the project root gives
 * it: another config through `--config`, another root through a directory, or another deploy
 * target through a variable that names a preset for Analog or Nitro.
 */
function overridesAnalogSetup(script: string): boolean {
  if (/\b(BUILD_PRESET|NITRO_PRESET|SERVER_PRESET)=/i.test(script)) {
    return true;
  }
  return script.split(/&&|\|\||[;|&]/).some((command) => {
    // Init reads a word in quotes, and no other shell syntax.
    const words = command
      .trim()
      .split(/\s+/)
      .map((word) => word.replace(/^(["'])(.*)\1$/, '$2'));
    let cli: string | undefined;
    let subcommand = false;
    /** What the word before is: an option that takes the next word as its value, or another one. */
    let option: 'value' | 'other' | undefined;
    for (const word of words) {
      if (!cli) {
        cli = VITE_CLI.exec(word)?.[1].toLowerCase();
      } else if (word.startsWith('-')) {
        const [name, value] = word.split('=');
        const listed = VITE_VALUE_OPTIONS.has(name);
        if (value !== undefined && !listed) {
          // The CLI reads what `=` gives an option without a value as a directory.
          return true;
        }
        option = value !== undefined ? undefined : listed ? 'value' : 'other';
      } else if (option === 'value') {
        option = undefined;
      } else if (option === 'other') {
        // After an option without a value, the CLI reads a word as a directory, or as a command
        // when that command has the option.
        return true;
      } else if (!subcommand && VITE_COMMANDS.has(word)) {
        subcommand = true;
      } else if (cli === 'vp' && !subcommand) {
        // Another command of Vite+, such as `vp test`, does not start the app.
        cli = undefined;
      } else {
        return true;
      }
    }
    return false;
  });
}

/**
 * Whether the project has options for Nitro outside the Vite config. Nitro merges them into the
 * ones that `analog()` gives it: from `nitro.config.*` and `.nitrorc` in the project root, and
 * from `nitro.*` in its `.config` folder.
 */
function hasNitroConfig(root: string): boolean {
  const shared = join(root, '.config');
  return (
    readdirSync(root).some((name) => /^(nitro\.config(\.|$)|\.nitrorc$)/i.test(name)) ||
    (isSourceDirectory(shared) && readdirSync(shared).some((name) => /^nitro(\.|$)/i.test(name)))
  );
}

/**
 * Whether init can tell from the scripts and the files of the project that the app runs on the
 * Vite config in its root and no other, for the deploy target of that config.
 *
 * Init does not read the workspace file of the Angular CLI or of Nx, which can name another
 * config or root for `ng` and `nx`.
 */
export function runsOnRootViteConfig(root: string): boolean {
  const scripts = readPackageJson(root)?.scripts;
  const otherSetup = Object.values(isPlainObject(scripts) ? scripts : {}).some(
    (script) => typeof script === 'string' && overridesAnalogSetup(script),
  );
  return !otherSetup && !hasNitroConfig(root);
}
