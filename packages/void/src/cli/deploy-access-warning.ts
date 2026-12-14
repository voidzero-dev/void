import type { BetterAuthPlugin } from 'better-auth';
import { loadVoidAuthConfig, projectAuthConfigImporter } from '../auth/config.ts';
import type { VoidAuthBuildOptions } from '../auth/drizzle.ts';
import { VOID_EMAIL_AUTH_PROVIDER } from '../auth/providers.ts';
import { getDatabaseAuthDateType, getDatabaseDialect } from '../config.ts';
import type { VoidConfig } from '../config.ts';
import { loadLocalEnv } from '../shared/env.ts';
import type { PlatformClient } from './client.ts';
import { formatUrl, log, sanitizeTerminalText } from './output.ts';

/** Sign-in methods the app set up, and where. */
export type ProtectedAppSignIn = { methods: Array<string>; source: string };

/** `cloudflareAccess()` is how an app signs in with Access, not a method protection turns off. */
const CLOUDFLARE_ACCESS_PLUGIN_ID = 'cloudflare-access';

const GUIDE_URL = 'https://void.cloud/guide/auth#void-platform';

function methodName(provider: string): string {
  return provider === VOID_EMAIL_AUTH_PROVIDER ? 'email and password' : provider;
}

/** Plugin IDs whose factory isn't the camel-cased ID. */
const PLUGIN_CALL_NAMES = new Map([
  ['email-otp', 'emailOTP'],
  ['generic-oauth', 'genericOAuth'],
]);

/** The name an app calls in `auth.ts`: `magicLink` for `magic-link`. */
function pluginCallName(id: string): string {
  return (
    PLUGIN_CALL_NAMES.get(id) ??
    id.replaceAll(/-([a-z0-9])/g, (_, letter: string) => letter.toUpperCase())
  );
}

/** A plugin signs people in when it adds a `/sign-in/…` or `/sign-up/…` endpoint. */
function isSignInPlugin(plugin: BetterAuthPlugin): boolean {
  return Object.values(plugin.endpoints ?? {}).some((endpoint) =>
    /^\/sign-(in|up)\//.test(endpoint.path ?? ''),
  );
}

/**
 * The sign-in methods the app chose itself: `auth.providers` in `void.config.ts`, and in
 * `auth.ts` the email, social providers and sign-in plugins it set rather than passed on from
 * `defaults`. Void's implicit email and password isn't the author's choice, so it isn't listed.
 * An app that lists `cloudflareAccess()` already turns its other methods off on every request,
 * so going public changes nothing and there is nothing to say. When `auth.ts` can't be
 * evaluated, the build reports that, and only `void.config.ts` is listed.
 */
export async function findOwnSignIn(
  root: string,
  config: VoidConfig,
  authConfigPath: string | null,
): Promise<Array<ProtectedAppSignIn>> {
  const providers = config.auth?.providers ?? [];
  const found: Array<ProtectedAppSignIn> = [];
  if (providers.length > 0) {
    found.push({ methods: providers.map(methodName), source: 'void.config.ts auth.providers' });
  }
  if (!authConfigPath) {
    return found;
  }
  let resolved: VoidAuthBuildOptions;
  try {
    const { resolveBuildAuthOptions } = await import('../auth/drizzle.ts');
    resolved = resolveBuildAuthOptions(
      {
        dialect: getDatabaseDialect(config),
        authDateType: getDatabaseAuthDateType(config),
        providers: config.auth?.providers ?? null,
        userConfig: await loadVoidAuthConfig(authConfigPath, projectAuthConfigImporter(root)),
      },
      { ...loadLocalEnv(root), ...process.env },
    );
  } catch {
    return found;
  }
  const { defaults, options } = resolved;
  const plugins = options.plugins ?? [];
  if (plugins.some((plugin) => plugin.id === CLOUDFLARE_ACCESS_PLUGIN_ID)) {
    return [];
  }
  const listed = new Set(providers.map(methodName));
  if (
    options.emailAndPassword !== defaults.emailAndPassword &&
    options.emailAndPassword?.enabled === true &&
    !listed.has(methodName(VOID_EMAIL_AUTH_PROVIDER))
  ) {
    found.push({
      methods: [methodName(VOID_EMAIL_AUTH_PROVIDER)],
      source: 'auth.ts emailAndPassword',
    });
  }
  if (options.socialProviders && options.socialProviders !== defaults.socialProviders) {
    const social = Object.entries(options.socialProviders)
      .filter(
        ([name, provider]) =>
          !listed.has(name) &&
          !(
            typeof provider === 'object' &&
            provider !== null &&
            'enabled' in provider &&
            provider.enabled === false
          ),
      )
      .map(([name]) => name);
    if (social.length > 0) {
      found.push({ methods: social, source: 'auth.ts socialProviders' });
    }
  }
  const signInPlugins = plugins.filter(isSignInPlugin).map((plugin) => pluginCallName(plugin.id));
  if (signInPlugins.length > 0) {
    found.push({ methods: signInPlugins, source: 'auth.ts plugins' });
  }
  return found;
}

/** The warning `void deploy` prints for a protected project whose app sets up its own sign-in. */
export function formatProtectedSignInWarning(
  slug: string,
  signIn: Array<ProtectedAppSignIn>,
  waitingForApproval: boolean,
): string {
  const name = sanitizeTerminalText(slug);
  const rows = signIn.map(({ methods, source }) => ({
    label: sanitizeTerminalText(methods.join(', ')),
    source,
  }));
  const width = Math.max(...rows.map(({ label }) => label.length));
  return [
    `${name} is protected by Cloudflare Access, so visitors sign in with their company identity. These sign-in methods are off while it is protected, and their /api/auth endpoints return 404:`,
    ...rows.map(({ label, source }) => `  • ${label.padEnd(width)}   ${source}`),
    waitingForApproval
      ? `A request to make ${name} public is waiting for a platform administrator. If it is approved, they turn on.`
      : 'They turn on if a platform administrator makes the project public.',
    formatUrl(GUIDE_URL),
  ].join('\n');
}

/**
 * Before the build: warns, without stopping the deploy, when the project is protected by
 * Cloudflare Access and the app sets up sign-in methods that protection turns off. Asks the
 * platform only when the app has such methods, and says nothing when it can't tell.
 */
export async function warnProtectedOwnSignIn(input: {
  root: string;
  project: { projectId: string; slug: string };
  config: VoidConfig;
  authEnabled: boolean;
  authConfigPath: string | null;
  client: PlatformClient;
}): Promise<void> {
  if (!input.authEnabled) {
    return;
  }
  const signIn = await findOwnSignIn(input.root, input.config, input.authConfigPath);
  if (signIn.length === 0) {
    return;
  }
  let zeroTrust: Awaited<ReturnType<PlatformClient['getProjectZeroTrust']>>;
  try {
    zeroTrust = await input.client.getProjectZeroTrust(input.project.projectId);
  } catch {
    // An older platform without the route, or one we can't read: nothing to say.
    return;
  }
  const project = zeroTrust.project;
  if (
    zeroTrust.platformStatus === 'not_configured' ||
    !project ||
    !(project.desired_protected || project.effective_protected)
  ) {
    return;
  }
  log.warn(
    formatProtectedSignInWarning(
      input.project.slug,
      signIn,
      zeroTrust.publicRequest?.state === 'waiting_approval',
    ),
  );
}
