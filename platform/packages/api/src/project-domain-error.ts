/** The permissions that the runtime token needs for a project domain, as in the Cloudflare dashboard. */
export type ProjectDomainPermission =
  | 'Zone Read'
  | 'DNS Write'
  | 'Workers Routes Edit'
  | 'SSL and Certificates Read';

/** A record, route or Worker domain in the zone that already serves one of the hostnames. */
export type ProjectDomainConflict = Readonly<{ type: string; name: string; target: string }>;

export type ProjectDomainErrorCode =
  | 'check_failed'
  | 'deployment_in_progress'
  | 'domain_has_records'
  | 'domain_in_use'
  | 'domain_limit_reached'
  | 'domain_not_found'
  | 'https_check_failed'
  | 'invalid_domain'
  | 'not_a_project_domain'
  | 'permission_missing'
  | 'preview_changed'
  | 'private_preview'
  | 'project_deleting'
  | 'project_domain_step_failed'
  | 'project_has_domain'
  | 'project_not_found'
  | 'zone_not_found';

/** Why a domain can't be assigned, set up or removed. The message says what to do. */
export class ProjectDomainError extends Error {
  constructor(
    readonly status: 400 | 404 | 409 | 502 | 503,
    readonly code: ProjectDomainErrorCode,
    message: string,
    readonly details?: Readonly<{
      permissions?: ReadonlyArray<ProjectDomainPermission>;
      conflicts?: ReadonlyArray<ProjectDomainConflict>;
    }>,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'ProjectDomainError';
  }
}

export function missingPermissions(
  hostname: string,
  permissions: ReadonlyArray<ProjectDomainPermission>,
): ProjectDomainError {
  return new ProjectDomainError(
    409,
    'permission_missing',
    `The platform's runtime token is missing permissions for ${hostname}: ${permissions.join(', ')}. Add them to the token, then try again.`,
    { permissions },
  );
}

export function domainHasRecords(
  hostname: string,
  conflicts: ReadonlyArray<ProjectDomainConflict>,
): ProjectDomainError {
  return new ProjectDomainError(
    409,
    'domain_has_records',
    `${hostname} is already in use. Remove the conflicting DNS records, Workers routes and Worker domains, or use another domain.`,
    { conflicts },
  );
}
