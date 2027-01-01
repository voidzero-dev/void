import type { BetterAuthPlugin } from 'better-auth';
import { noteVerifiedAccessPerson } from '../app-call/state.ts';
import { CLOUDFLARE_ACCESS_PLUGIN_ID, accessSessionPlugin } from './access-session.ts';
import type { CloudflareAccessIdentity } from './access-session.ts';
import { nonEmptyString, resolveIdentitySource } from './cloudflare-access-identity.ts';
import type { AccessIdentitySource } from './cloudflare-access-identity.ts';
import { withVoidAuthRequest } from './request-plugins.ts';
import type { VoidAuthRequest } from './request-plugins.ts';

export type CloudflareAccessOptions = {
  /**
   * Your Zero Trust team domain, such as `https://your-team.cloudflareaccess.com`.
   * It is the tokens' issuer and serves their signing keys.
   */
  teamDomain: string;
  /**
   * The Application Audience (AUD) tag of the Access application in front of
   * the app, or several. A token must carry one. An empty value signs nobody in.
   */
  audience: string | ReadonlyArray<string>;
  /**
   * The user to sign in on Void's dev server when a request carries no Access
   * token. Ignored in production builds.
   */
  devUser?: { email: string; name?: string | undefined } | undefined;
  /**
   * Whether a call from another app (`callApp()`) gets a local user for the person it carries.
   * `getAccessIdentity()` returns that person either way.
   *
   * - omitted: `getUser()` is `null` on every app call;
   * - `'existing'`: the user whose verified email matches, or `null`;
   * - `'create'`: the same, and a new user when nobody has that email.
   *
   * An app call never saves a session, sets a cookie or changes an account. A user whose email
   * isn't verified is matched only after their own visit through Access verifies it, which first
   * deletes the account's logins and sessions, since anyone could have signed up with that email.
   */
  appCallUsers?: 'existing' | 'create' | undefined;
};

function createPlugin(
  source: AccessIdentitySource,
  options: CloudflareAccessOptions,
  bound: VoidAuthRequest | null,
): BetterAuthPlugin {
  const { devUser } = options;
  // Only Void's dev server sets `dev`; outside a Void request there is none.
  const devEmail = bound?.dev ? nonEmptyString(devUser?.email)?.toLowerCase() : null;
  const devIdentity: CloudflareAccessIdentity | null = devEmail
    ? { email: devEmail, name: nonEmptyString(devUser?.name) }
    : null;
  return accessSessionPlugin({
    id: CLOUDFLARE_ACCESS_PLUGIN_ID,
    source,
    devIdentity,
    bound,
    guardTakeover: false,
    appCallUsers: options.appCallUsers ?? null,
  });
}

/**
 * Signs visitors in from the Cloudflare Access token in front of the app. Each
 * session lookup verifies the request's `cf-access-jwt-assertion`, creates the
 * user from its claims on first sight, and starts a session. A WebSocket
 * upgrade without a session gets the token's user for that connection only and
 * saves no session. A session lasts only while its requests carry a verified
 * token for the same person.
 *
 * The app serves only Better Auth's `get-session` and `sign-out` endpoints.
 */
export function cloudflareAccess(options: CloudflareAccessOptions): BetterAuthPlugin {
  const { appCallUsers } = options;
  // Often from an environment variable, which the type can't check.
  if (appCallUsers !== undefined && appCallUsers !== 'existing' && appCallUsers !== 'create') {
    throw new Error(
      `cloudflareAccess: appCallUsers must be 'existing' or 'create', or left out. It is ${JSON.stringify(appCallUsers)}.`,
    );
  }
  const verify = resolveIdentitySource(options);
  // The person this app verified itself goes with its own app calls on a native deploy.
  const source: AccessIdentitySource = async (headers) => {
    const access = await verify(headers);
    if (access.status === 'verified') {
      noteVerifiedAccessPerson({ ...access.identity, sub: null });
    }
    return access;
  };
  return withVoidAuthRequest(createPlugin(source, options, null), (request) =>
    createPlugin(source, options, request),
  );
}
