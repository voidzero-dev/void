/**
 * When Void routes Browser Run calls (such as `void/image`) to remote Cloudflare
 * Browser Run instead of local Chromium.
 *
 * - `"always"` — `vp dev`, `vp build`, `vp preview`, and `void deploy`
 * - `"build"`  — `vp build`, `vp preview`, and `void deploy` (default; local Chromium in `vp dev`)
 * - `"deploy"` — `void deploy` only (local Chromium in `vp dev` and standalone `vp build`)
 * - `"never"`  — local Chromium everywhere
 */
export type BrowserRemoteMode = 'always' | 'build' | 'deploy' | 'never';

/**
 * Environment variable that overrides `browser.remote` in `void.config.ts`.
 */
export const BROWSER_REMOTE_ENV = 'VOID_BROWSER_REMOTE';

/**
 * Accepted string values for `browser.remote` and `VOID_BROWSER_REMOTE`.
 */
export const VALID_BROWSER_REMOTE_MODES: ReadonlySet<string> = new Set<BrowserRemoteMode>([
  'always',
  'build',
  'deploy',
  'never',
]);

/**
 * Lifecycle phase used to decide whether remote Browser Run is active.
 */
export type BrowserRemotePhase = 'dev' | 'build' | 'deploy';

/**
 * Resolve the effective `browser.remote` mode with precedence:
 *   1. `VOID_BROWSER_REMOTE` environment variable
 *   2. `browser.remote` in `void.config.ts`
 *   3. Legacy `cloudflare.browser.remote` boolean (`true` → `"always"`, `false` → `"never"`)
 *   4. Default: `"build"`
 */
export function resolveBrowserRemoteMode(
  configBrowserRemote: BrowserRemoteMode | undefined,
  cloudflareBrowserRemote?: boolean,
  env: NodeJS.ProcessEnv = process.env,
): BrowserRemoteMode {
  const rawEnv = env[BROWSER_REMOTE_ENV]?.trim();
  if (rawEnv) {
    if (!VALID_BROWSER_REMOTE_MODES.has(rawEnv)) {
      throw new Error(
        `config: ${BROWSER_REMOTE_ENV}="${rawEnv}" is invalid. Valid values: ${Array.from(VALID_BROWSER_REMOTE_MODES).join(', ')}.`,
      );
    }
    return rawEnv as BrowserRemoteMode;
  }
  if (configBrowserRemote !== undefined) {
    return configBrowserRemote;
  }
  if (cloudflareBrowserRemote === true) {
    return 'always';
  }
  if (cloudflareBrowserRemote === false) {
    return 'never';
  }
  return 'build';
}

/**
 * Whether `mode` enables remote Cloudflare Browser Run for the given lifecycle `phase`.
 */
export function shouldUseRemoteBrowser(
  mode: BrowserRemoteMode,
  phase: BrowserRemotePhase,
): boolean {
  if (mode === 'always') {
    return true;
  }
  if (mode === 'build') {
    return phase === 'build' || phase === 'deploy';
  }
  if (mode === 'deploy') {
    return phase === 'deploy';
  }
  return false;
}
