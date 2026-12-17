import type { BetterAuthPlugin } from 'better-auth';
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
};

function createPlugin(
  source: AccessIdentitySource,
  devUser: CloudflareAccessOptions['devUser'],
  bound: VoidAuthRequest | null,
): BetterAuthPlugin {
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
    takeOver: false,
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
  const source = resolveIdentitySource(options);
  return withVoidAuthRequest(createPlugin(source, options.devUser, null), (request) =>
    createPlugin(source, options.devUser, request),
  );
}
