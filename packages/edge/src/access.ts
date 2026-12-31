import { VoidHeader } from './void-headers.ts';

export type ProjectZeroTrustRouting = Readonly<{
  teamDomain: string;
  audiences: ReadonlyArray<Readonly<{ hostname: string; audience: string }>>;
}>;

/**
 * Platform dispatch owns every request header with this prefix. It deletes client copies on every
 * request and sets the ones below on a protected request after it verifies the Access token.
 */
export const ACCESS_IDENTITY_HEADER_PREFIX = 'void-access-';
/** The email address from the visitor's verified Access token. */
export const ACCESS_EMAIL_HEADER: typeof VoidHeader.AccessEmail.name = VoidHeader.AccessEmail.name;
/** The visitor's Access user ID (`sub`). */
export const ACCESS_SUB_HEADER: typeof VoidHeader.AccessSub.name = VoidHeader.AccessSub.name;
/** The `name` claim, percent-encoded, when the verified token carries one. */
export const ACCESS_NAME_HEADER: typeof VoidHeader.AccessName.name = VoidHeader.AccessName.name;
/**
 * The ID of the project whose hostname the token was verified for. Dispatch sets it on every
 * request to a host whose Access application the platform manages, and on no other request.
 */
export const ACCESS_PROJECT_HEADER: typeof VoidHeader.AccessProject.name =
  VoidHeader.AccessProject.name;
/** The AUD tag of the platform's Access application that the token was verified for. */
export const ACCESS_AUDIENCE_HEADER: typeof VoidHeader.AccessAudience.name =
  VoidHeader.AccessAudience.name;

/**
 * Dispatch replaces the Access token with this value. The token is valid on every project behind
 * the same Access application, so a project must never see it. Workers built with an SDK that
 * predates the identity headers keep treating the request as credentialed, because they only
 * check that the header is present.
 */
export const ACCESS_ASSERTION_PLACEHOLDER = 'void-stripped';

/**
 * Platform binding on Workers deployed behind a dispatch that owns the headers above. Without it
 * a Worker can't tell those headers from ones a client sent through an older dispatch.
 */
export const ACCESS_IDENTITY_BINDING = '__VOID_ACCESS_IDENTITY';

/** The visitor's Access token, which Cloudflare Access adds to every request it lets through. */
export const ACCESS_ASSERTION_HEADER = 'cf-access-jwt-assertion';

/** Whether `name` (lowercase) says who Access signed in: its token, or what dispatch sets for it. */
export function isAccessHeader(name: string): boolean {
  return name === ACCESS_ASSERTION_HEADER || name.startsWith(ACCESS_IDENTITY_HEADER_PREFIX);
}

/** Whether Void can sign a user in by the request header `name` (lowercase). The only list of them. */
export function isSignInHeader(name: string): boolean {
  return name === 'cookie' || name === 'authorization' || isAccessHeader(name);
}

/** Whether the request carries a header that Void can sign a user in by. */
export function hasSignInHeader(headers: Headers): boolean {
  return [...headers.keys()].some(isSignInHeader);
}

/** Whether the request carries any dispatch-owned Access identity header. */
export function hasAccessIdentityHeaders(headers: Headers): boolean {
  for (const name of headers.keys()) {
    if (name.startsWith(ACCESS_IDENTITY_HEADER_PREFIX)) {
      return true;
    }
  }
  return false;
}
