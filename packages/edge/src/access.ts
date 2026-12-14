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
 * Platform binding on Workers deployed behind a dispatch that owns the headers above. Without it
 * a Worker can't tell those headers from ones a client sent through an older dispatch.
 */
export const ACCESS_IDENTITY_BINDING = '__VOID_ACCESS_IDENTITY';

/** Whether the request carries any dispatch-owned Access identity header. */
export function hasAccessIdentityHeaders(headers: Headers): boolean {
  for (const name of headers.keys()) {
    if (name.startsWith(ACCESS_IDENTITY_HEADER_PREFIX)) {
      return true;
    }
  }
  return false;
}
