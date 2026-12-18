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
