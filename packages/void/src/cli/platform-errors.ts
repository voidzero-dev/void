import { stripVTControlCharacters } from 'node:util';
import { hasOwnKey } from '../shared/has-own-key.ts';

type PlatformErrorPayload = {
  error?: string;
  message?: string;
  deployment?: string;
  minVersion?: string;
  clientVersion?: string;
};

/**
 * The platform API error codes this CLI acts on. Every error body carries a stable
 * snake_case `error` code and a `message` to show. [Error codes](../../../../docs/reference/platform-api-errors.md)
 */
export type PlatformErrorCode =
  | 'account_suspended'
  | 'analytics_unavailable'
  | 'authorization_required'
  | 'capability_unavailable'
  | 'cli_outdated'
  | 'connect_authorization_required'
  | 'deploy_build_inactive'
  | 'deploy_credential_revoked'
  | 'forbidden'
  | 'github_already_linked'
  | 'github_connection_not_found'
  | 'github_identity_conflict'
  | 'github_identity_required'
  | 'github_oauth_not_configured'
  | 'installation_access_revoked'
  | 'installation_inactive'
  | 'installation_not_found'
  | 'invalid_connect_grant'
  | 'invalid_host'
  | 'invalid_token'
  | 'no_public_request'
  | 'platform_busy'
  | 'platform_disabled'
  | 'project_already_connected'
  | 'project_deleting'
  | 'project_invitation_expired'
  | 'project_invitation_not_found'
  | 'project_invitation_not_pending'
  | 'project_member_exists'
  | 'project_member_not_found'
  | 'project_not_found'
  | 'project_owner_cannot_leave'
  | 'project_owner_not_member'
  | 'project_owner_suspended'
  | 'project_slug_too_short'
  | 'provider_notice_not_accepted'
  | 'public_request_closed'
  | 'registered_user_not_found'
  | 'repository_not_accessible'
  | 'security_model_not_allowed'
  | 'security_public_request_has_urgent_findings'
  | 'session_revoked'
  | 'too_many_pending_invitations'
  | 'unauthorized'
  | 'user_not_found'
  | 'worker_modules_missing';

const PLATFORM_ERROR_CODE = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/;

/**
 * Platforms before 1.19.0 answer with a sentence in `error`. These are the sentences this CLI
 * acts on, as the codes later platforms send. Delete this table and its use in
 * `platformErrorCode()` once `MIN_PLATFORM_VERSION` is 1.19.0 or later.
 */
const LEGACY_PLATFORM_ERROR_CODES = {
  'account suspended': 'account_suspended',
  'analytics unavailable': 'analytics_unavailable',
  'connection not found': 'github_connection_not_found',
  'deploy credential revoked or expired': 'deploy_credential_revoked',
  'deploy token build is no longer active': 'deploy_build_inactive',
  'installation access revoked': 'installation_access_revoked',
  'installation is not active': 'installation_inactive',
  'installation not found': 'installation_not_found',
  'invalid connect grant': 'invalid_connect_grant',
  'invalid host parameter': 'invalid_host',
  'invalid or expired token': 'invalid_token',
  'missing authorization header': 'authorization_required',
  'missing token': 'unauthorized',
  'no public request': 'no_public_request',
  'platform busy': 'platform_busy',
  'platform capability unavailable': 'capability_unavailable',
  'Platform disabled': 'platform_disabled',
  'project already connected': 'project_already_connected',
  'project has too many pending invitations': 'too_many_pending_invitations',
  'project invitation has expired': 'project_invitation_expired',
  'project invitation is no longer pending': 'project_invitation_not_pending',
  'project invitation not found': 'project_invitation_not_found',
  'project is being deleted': 'project_deleting',
  'project member not found': 'project_member_not_found',
  'project not found': 'project_not_found',
  'project owner suspended': 'project_owner_suspended',
  'provider notice not accepted': 'provider_notice_not_accepted',
  'public request closed': 'public_request_closed',
  'registered user not found': 'registered_user_not_found',
  'repository not accessible by installation': 'repository_not_accessible',
  'security model not allowed': 'security_model_not_allowed',
  'security public request has urgent findings': 'security_public_request_has_urgent_findings',
  'session revoked; sign in again': 'session_revoked',
  'the project owner cannot be invited or changed as a member': 'project_owner_not_member',
  'the project owner cannot leave the project': 'project_owner_cannot_leave',
  'the selected plan does not permit short slugs (5 characters or fewer)': 'project_slug_too_short',
  'user is already a project member': 'project_member_exists',
  'user not found': 'user_not_found',
} as const satisfies Record<string, PlatformErrorCode>;

/**
 * The body's error code: the `error` field when it is a snake_case code, or the code for a
 * sentence an older platform sent. An unknown sentence has no code.
 */
export function platformErrorCode(
  payload: Readonly<{ error?: unknown }> | null,
): string | undefined {
  const error = payload?.error;
  if (typeof error !== 'string' || !error) {
    return undefined;
  }
  if (PLATFORM_ERROR_CODE.test(error)) {
    return error;
  }
  return hasOwnKey(LEGACY_PLATFORM_ERROR_CODES, error)
    ? LEGACY_PLATFORM_ERROR_CODES[error]
    : undefined;
}

/** A sentence an older platform put in `error` that maps to no code; shown as the explanation. */
function legacyErrorSentence(payload: PlatformErrorPayload): string | undefined {
  return payload.error && !PLATFORM_ERROR_CODE.test(payload.error)
    ? plainExplanation(payload.error)
    : undefined;
}

export type ProjectPermission = 'read' | 'configure' | 'deploy' | 'settings' | 'members' | 'owner';

export function parsePlatformErrorBody(body: string): PlatformErrorPayload | null {
  try {
    const parsed: unknown = JSON.parse(body);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    const result: PlatformErrorPayload = {};
    for (const key of ['error', 'message', 'deployment', 'minVersion', 'clientVersion'] as const) {
      const value = (parsed as Record<string, unknown>)[key];
      if (typeof value === 'string') {
        result[key] = value;
      }
    }
    return result;
  } catch {
    return null;
  }
}

function plainExplanation(value: string | undefined): string | undefined {
  const text = value
    ? stripVTControlCharacters(value)
        // Keep line breaks and tabs, but not control characters that rewrite the terminal.
        // eslint-disable-next-line no-control-regex
        .replaceAll(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ')
        .trim()
    : undefined;
  // Error fields should contain an explanation, not another serialized response
  // or an upstream login/error page. Keep the original body on PlatformApiError.
  return text && !text.startsWith('{') && !text.startsWith('[') && !/<[^>]+>/.test(text)
    ? text
    : undefined;
}

export function platformErrorMessage(payload: PlatformErrorPayload | null): string | undefined {
  const message = plainExplanation(payload?.message);
  return message &&
    !/^(forbidden|unauthorized|access denied|permission denied)[.!]?$/i.test(message)
    ? message
    : undefined;
}

function unexplainedRejection(status: number): string {
  if (status === 401) {
    return 'Authentication was rejected. Check the credentials for the selected platform and any access gateway in front of it.';
  }
  if (status === 403) {
    return 'Access was denied by the platform or its access gateway. Check the selected platform and ask its administrator to confirm your access.';
  }
  return 'The platform did not provide an explanation. Retry the operation; if it still fails, contact the platform administrator.';
}

function permissionMessage(permission?: ProjectPermission): string {
  if (permission === 'owner') {
    return 'Only the project owner can perform this action. Ask the owner to run it using their platform login.';
  }
  if (permission === 'read') {
    return 'This action requires project membership (reader or higher). Ask a project admin or owner for access.';
  }
  if (permission === 'settings' || permission === 'members') {
    return 'This action requires admin or owner access. Ask a project admin or owner to confirm your access.';
  }
  if (permission === 'configure' || permission === 'deploy') {
    return 'This action requires collaborator, admin, or owner access. Ask a project admin or owner to confirm your access.';
  }
  return 'Ask the platform administrator to check your access to this action.';
}

/**
 * What to do about a rejection when the platform sent no `message`. Platforms from 1.19.0
 * explain every error themselves, so this only fills in for older ones.
 */
const rejectionGuidance = {
  invalid_token:
    'The platform reported an invalid or expired token. Sign in again with `void connect <platform-url>`, or replace `VOID_TOKEN` if you supplied it.',
  authorization_required:
    'A platform login or token is required. Sign in with `void connect <platform-url>`, or supply a valid `VOID_TOKEN` for that platform.',
  session_revoked:
    'Your platform session was revoked. Sign in again with `void connect <platform-url>`, or replace `VOID_TOKEN` if you supplied it.',
  user_not_found:
    'This account is no longer available. Contact the platform administrator or sign in with an active account on this platform.',
  deploy_credential_revoked:
    'This project deploy credential was revoked or expired. Ask the project owner to issue a replacement and update the credential used by your automation.',
  deploy_build_inactive:
    'This build is no longer active. Start a new build to obtain a valid deployment credential.',
  github_identity_required:
    'Link your GitHub account with `void github link`, then retry this operation.',
  connect_authorization_required:
    'This GitHub repository requires authorization. Run `void github connect` in an interactive terminal to authorize access, then retry.',
  invalid_connect_grant: 'GitHub authorization failed or expired. Run `void github connect` again.',
  installation_access_revoked:
    'Access to this GitHub installation was revoked. Ask its administrator to restore access, then run `void github join`.',
  account_suspended:
    'This account is suspended. Contact the platform administrator to restore access.',
  project_owner_suspended:
    'The project owner is suspended. Ask the owner to contact the platform administrator.',
  project_deleting:
    'This project is being deleted. Wait for deletion to finish before creating a replacement.',
  registered_user_not_found:
    'No registered account matches that email address. Ask the recipient to sign in to this platform first, then invite their registered email.',
  project_owner_not_member:
    'The project owner cannot be invited or changed through team membership commands. Choose another member.',
  project_owner_cannot_leave:
    'The project owner cannot leave. Ask a platform administrator to transfer ownership first.',
  project_member_exists:
    'This user is already a project member. Use `void project team list` to find their user ID, then `void project team role` to change their role.',
  project_member_not_found:
    'This user is no longer a project member. Run `void project team list` to check current members.',
  too_many_pending_invitations:
    'This project has reached its pending invitation limit. Run `void project team invitations` and revoke invitations that are no longer needed.',
} satisfies Partial<Record<PlatformErrorCode, string>>;

export function formatPlatformApiError(
  action: string,
  status: number,
  body: string,
  permission?: ProjectPermission,
): string {
  const parsed = parsePlatformErrorBody(body);
  const message = platformErrorMessage(parsed);
  const code = platformErrorCode(parsed);
  if (status === 426 && code === 'cli_outdated' && message) {
    return message;
  }
  if (!parsed) {
    if (status === 401 || status === 403) {
      const plain = plainExplanation(body);
      const explanation =
        plain && !/^(forbidden|unauthorized|access denied|permission denied)[.!]?$/i.test(plain)
          ? plain.replaceAll(/\s+/g, ' ').slice(0, 240)
          : unexplainedRejection(status);
      return `${action} (HTTP ${status}): ${explanation}`;
    }
    // Keep the raw status and body of other opaque provider failures for diagnostics.
    return `${action}: ${status} ${body}`;
  }
  const detail =
    message ??
    (status === 403 && code === 'forbidden'
      ? `Access denied. ${permissionMessage(permission)}`
      : ((code && hasOwnKey(rejectionGuidance, code) ? rejectionGuidance[code] : undefined) ??
        (status === 401 && code === 'unauthorized'
          ? rejectionGuidance.invalid_token
          : legacyErrorSentence(parsed))));
  return `${action} (HTTP ${status}): ${detail || unexplainedRejection(status)}`;
}
