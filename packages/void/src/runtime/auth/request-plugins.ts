import type { BetterAuthOptions, BetterAuthPlugin } from 'better-auth';

/**
 * What Void knows about the request being handled: the request itself and
 * whether the app runs on Void's dev server. Better Auth calls such as
 * `auth.api.getSession({ headers })` carry neither.
 *
 * One auth instance serves many requests, so `request` is the one handled when
 * it is read: read it in a hook, not when the plugin is created.
 */
export type VoidAuthRequest = {
  request: Request;
  dev: boolean;
  /**
   * Whether the browser never gets the cookies that a session lookup sets: in a call of the app to
   * itself, and in a WebSocket room. A session saved there would belong to nobody, and ending one
   * would leave the browser with a cookie that no longer works, so a plugin must do neither.
   */
  discardsCookies?: boolean;
};

// `Symbol.for` so a plugin from another copy of this module (Vite's SSR module
// runner and Void's bundled runtime in dev) still matches.
const BIND_REQUEST: unique symbol = Symbol.for('void.auth.bindRequest.v1');

type RequestBoundPlugin = BetterAuthPlugin & {
  [BIND_REQUEST]?: (request: VoidAuthRequest) => BetterAuthPlugin;
};

/**
 * Marks a plugin that needs the current request: Void replaces it with
 * `bind(request)` in each auth instance it creates. `plugin` is what runs
 * anywhere else, so it should make no assumptions about the request.
 */
export function withVoidAuthRequest(
  plugin: BetterAuthPlugin,
  bind: (request: VoidAuthRequest) => BetterAuthPlugin,
): BetterAuthPlugin {
  const marked: RequestBoundPlugin = { ...plugin, [BIND_REQUEST]: bind };
  return marked;
}

/**
 * Gives the request to the plugins marked with `withVoidAuthRequest`. Returns
 * new options and plugins, since an object-form `auth.ts` shares one plugin
 * object between concurrent requests.
 */
export function bindVoidAuthRequest(
  options: BetterAuthOptions,
  request: VoidAuthRequest,
): BetterAuthOptions {
  const plugins = options.plugins;
  if (!plugins?.some((plugin) => bindOf(plugin))) {
    return options;
  }
  return {
    ...options,
    plugins: plugins.map((plugin) => bindOf(plugin)?.(request) ?? plugin),
  };
}

function bindOf(plugin: RequestBoundPlugin | undefined): RequestBoundPlugin[typeof BIND_REQUEST] {
  const bind = plugin?.[BIND_REQUEST];
  return typeof bind === 'function' ? bind : undefined;
}
