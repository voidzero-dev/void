/**
 * The sentences that platforms and CLIs before 1.19.0 put in an error body's `error` field and
 * branch on, with the code that replaced each one. One table serves both directions:
 *
 * - A current CLI reads these sentences from an older platform as their codes. Delete that use
 *   once the CLI's `MIN_PLATFORM_VERSION` is 1.19.0 or later.
 * - A current platform sends these sentences instead of their codes to a CLI older than 1.19.0,
 *   which still branches on them. Delete that use once the API's `MIN_CLI_VERSION` is 1.19.0
 *   or later.
 *
 * Each code appears once, so the table reads the same way in both directions.
 */
export const LEGACY_PLATFORM_ERROR_SENTENCES = {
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
} as const;

/** The first CLI and platform release that put a snake_case code in `error`. */
export const FIRST_CODED_ERROR_VERSION = '1.19.0';
