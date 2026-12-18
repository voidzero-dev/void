import { SECURITY_ERRORS } from '@void/platform/security-policy';
import type { SecurityError, SecurityErrorName } from '@void/platform/security-policy';

/** Every `error` code a refused security request answers with. */
export type SecurityErrorCode =
  | SecurityError['code']
  | 'finding_not_found'
  | 'finding_severity_not_editable'
  | 'invalid_argument'
  | 'not_found'
  | 'project_deleting'
  | 'revision_conflict'
  | 'security_check_in_progress'
  | 'security_check_too_large'
  | 'security_check_upload_missing'
  | 'security_no_model'
  | 'security_not_in_scope'
  | 'security_provider_key_rejected';

/**
 * A refused security audit request. `code` is the `error` code the CLI matches
 * (`SECURITY_ERRORS` in `@void/platform/security-policy`); `details` holds the extra
 * fields the spec names for that code (for example `missing` for an entitlement miss).
 */
export class SecurityApiError extends Error {
  readonly status: 400 | 404 | 409 | 413 | 422 | 503;
  readonly code: SecurityErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(
    status: SecurityApiError['status'],
    code: SecurityErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'SecurityApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }

  /** An error from the shared `SECURITY_ERRORS` list. */
  static of(
    name: SecurityErrorName,
    message: string,
    details?: Record<string, unknown>,
  ): SecurityApiError {
    const { code, status } = SECURITY_ERRORS[name];
    return new SecurityApiError(status, code, message, details);
  }

  /** A malformed request: wrong field, value out of range. */
  static invalid(message: string): SecurityApiError {
    return new SecurityApiError(400, 'invalid_argument', message);
  }
}

/**
 * The stored policy row cannot be read. Paths that must fail closed (the public gate,
 * its Zero Trust refusals) read the policy strictly and answer 503 with this error.
 */
export class SecurityPolicyUnreadableError extends SecurityApiError {
  constructor(reason: string) {
    super(
      SECURITY_ERRORS.policyUnreadable.status,
      SECURITY_ERRORS.policyUnreadable.code,
      `The saved security audit policy cannot be read (${reason}). Save the policy again: void platform security policy <disabled|public|all|selected>`,
    );
    this.name = 'SecurityPolicyUnreadableError';
  }
}
