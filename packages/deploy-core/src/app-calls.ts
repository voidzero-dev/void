/**
 * Names for app-to-app calls (record 0105) that the deploy manifest, the SDK and the platform
 * share. `@void/edge/app-call` re-exports them beside the runtime rules.
 */

/** A name in `apps` or `callers`: a letter, then letters, digits, `_` or `-`. */
export const APP_NAME_PATTERN: RegExp = /^[A-Za-z][A-Za-z0-9_-]{0,62}$/;

/** A platform project slug, as `callers` and `apps` name projects. */
export const PROJECT_SLUG_PATTERN: RegExp = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

function appVariableSuffix(app: string): string {
  return app.toUpperCase().replaceAll('-', '_');
}

/** The binding a caller's Worker calls the app named `app` through: `__VOID_APP_INBOX`. */
export function appCallBindingName(app: string): string {
  return `__VOID_APP_${appVariableSuffix(app)}`;
}

/** The dev server sends calls for `app` to this URL, when set: `VOID_APP_INBOX_URL`. */
export function appCallDevUrlVariable(app: string): string {
  return `VOID_APP_${appVariableSuffix(app)}_URL`;
}

/** A project allowed to call an app: the platform project's slug. */
export type CallerProject = { project: string };

/**
 * One route an app's router can run for an app call, in the order the router tries them, so the
 * first entry that matches a request is the route that runs it.
 */
export type AppCallRoute = {
  /** Void route syntax: `/api/items/:id`, `/files/:path{.+}`. */
  pattern: string;
  /** The methods it answers, where `GET` answers `HEAD` too. Unset when it answers every method. */
  methods?: Array<string> | undefined;
  /** The `callers` names its route file's `allowApps` grants. Empty when it grants none. */
  apps: Array<string>;
};

/**
 * Who may call an app, and through which routes: `callers` and `appCallRoutes` in its deploy
 * manifest, which dispatch reads from the routing entry for its early check. The callee's own
 * route gate decides on the route its router matched.
 */
export type AppCallGate = {
  callers: Record<string, CallerProject>;
  appCallRoutes: Array<AppCallRoute>;
  /** The app's WebSocket routes in router order, when an app may open one. */
  appCallSocketRoutes?: Array<AppCallRoute> | undefined;
};
