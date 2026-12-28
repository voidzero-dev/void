import type { PlanLimitCapability } from '@void/platform/plans';
import type { Context } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { busyBody } from '../cloudflare-read-budget.ts';
import type { PlatformBusyError } from '../cloudflare-read-budget.ts';
import type { ApiEnv } from '../env.ts';
import { SecurityApiError } from '../security/errors.ts';
import type { SecurityErrorCode } from '../security/errors.ts';
import { ZeroTrustUnavailableError } from '../zero-trust/errors.ts';

/**
 * Every `error` code the operator API answers with. Operator clients branch on these, so a
 * new failure gets a new snake_case code here rather than prose. Security refusals keep
 * their shared `SecurityErrorCode`.
 */
export type OperatorErrorCode =
  | SecurityErrorCode
  | 'access_human_identity_required'
  | 'access_verification_required'
  | 'ai_logging_publish_failed'
  | 'ai_logging_publish_pending'
  | 'already_migrated'
  | 'asset_migration_unverified'
  | 'attempt_too_recent'
  | 'build_logs_read_failed'
  | 'build_not_found'
  | 'capability_unavailable'
  | 'confirmation_required'
  | 'conflict'
  | 'custom_plan_reset'
  | 'default_plan'
  | 'deployment_unprotected'
  | 'email_domain_error'
  | 'forbidden'
  | `${PlanLimitCapability}_disabled`
  | 'invalid_argument'
  | 'invalid_content_type'
  | 'invalid_cursor'
  | 'invalid_installation'
  | 'invalid_json'
  | 'invalid_plan'
  | 'invalid_plan_configuration'
  | 'invalid_protection'
  | 'invalid_request'
  | 'invalid_saved_plan_ai_logging'
  | 'invalid_saved_plan_catalog'
  | 'invalid_saved_zero_trust_configuration'
  | 'invalid_state'
  | 'invalid_zero_trust_configuration'
  | 'invitation_pending'
  | 'last_admin'
  | 'lifecycle_busy'
  | 'mirror_failed'
  | 'no_live_deployment'
  | 'normalization_unverified'
  | 'not_found'
  | 'operation_too_recent'
  | 'operator_error'
  | 'owner_missing'
  | 'ownership_state_conflict'
  | 'ownership_transfer_blocked'
  | 'ownership_transfer_rollout_pending'
  | 'partial_failure'
  | 'plan_archived'
  | 'plan_exists'
  | 'plan_has_accounts'
  | 'plan_limit'
  | 'plan_reconciliation_pending'
  | 'plan_rollout_pending'
  | 'platform_busy'
  | 'preview_changed'
  | 'project_busy'
  | 'project_deleting'
  | 'project_limit'
  | 'queue_routing_requires_reconciliation'
  | 'reauthentication_required'
  | 'revision_conflict'
  | 'rotation_unavailable'
  | 'security_input_unavailable'
  | 'security_not_in_scope'
  | 'security_scan_in_progress'
  | 'security_scan_not_cancelable'
  | 'security_scheduler_unavailable'
  | 'token_check_failed'
  | 'token_permission_missing'
  | 'unauthorized'
  | 'worker_read_failed'
  | 'workflow_runtime_unsupported'
  | 'zero_trust_not_ready'
  | 'zero_trust_reconciliation_failed'
  | 'zero_trust_unavailable';

export class OperatorError extends Error {
  readonly status: ContentfulStatusCode;
  readonly code: OperatorErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(
    status: number,
    message: string,
    code: OperatorErrorCode = 'operator_error',
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'OperatorError';
    this.status = status as ContentfulStatusCode;
    this.code = code;
    this.details = details;
  }
}

/** The platform would now do something that whoever confirmed a change didn't see. */
export function previewChangedError(
  changes: ReadonlyArray<string>,
  done = 'Void changed nothing',
): OperatorError {
  return new OperatorError(
    409,
    `The platform changed after the preview: ${changes.join(', and ')}. ${done}. Preview the change again, then confirm it.`,
    'preview_changed',
  );
}

export function securityOperatorError(error: SecurityApiError): OperatorError {
  return new OperatorError(error.status, error.message, error.code, error.details);
}

/** A refusal of the security or Zero Trust code as an `OperatorError`. Other errors stay as they are. */
export function asOperatorError<T>(error: T): T | OperatorError {
  if (error instanceof SecurityApiError) {
    return securityOperatorError(error);
  }
  if (error instanceof ZeroTrustUnavailableError) {
    // A Zero Trust change that can't run now. Nothing was recorded.
    return new OperatorError(409, error.message, 'zero_trust_not_ready');
  }
  return error;
}

/**
 * A refused Cloudflare read as the operator API's 503 `platform_busy`, with
 * `details.retryAfterSeconds` for `void operator ... --follow` to wait on.
 */
export function operatorBusyError(error: PlatformBusyError): OperatorError {
  const body = busyBody(error.retryAfterSeconds);
  return new OperatorError(503, body.message, body.error, {
    retryAfterSeconds: body.retryAfterSeconds,
  });
}

export async function readBody(context: Context<ApiEnv>): Promise<Record<string, unknown>> {
  if (
    context.req.header('Content-Type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json'
  ) {
    throw new OperatorError(415, 'Send an application/json request body.', 'invalid_content_type');
  }
  let body: unknown;
  try {
    body = await context.req.json();
  } catch {
    throw new OperatorError(400, 'The request body must be valid JSON.', 'invalid_json');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new OperatorError(400, 'The request body must be a JSON object.', 'invalid_json');
  }
  dryRun(body as Record<string, unknown>);
  return body as Record<string, unknown>;
}

export function stringField(
  body: Record<string, unknown>,
  key: string,
  options: { optional?: boolean; maxLength?: number } = {},
): string {
  const value = body[key];
  if (value === undefined && options.optional) {
    return '';
  }
  if (typeof value !== 'string' || !value.trim() || value.length > (options.maxLength ?? 512)) {
    throw new OperatorError(
      400,
      `${key} must be a nonempty string of at most ${options.maxLength ?? 512} characters.`,
      'invalid_argument',
    );
  }
  return value.trim();
}

type Pagination = {
  page: number;
  limit: number;
  offset: number;
};

export function pagination(context: Context<ApiEnv>): Pagination {
  const parse = (name: string, fallback: number, maximum: number): number => {
    const raw = context.req.query(name);
    if (raw === undefined) {
      return fallback;
    }
    if (!/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) > maximum) {
      throw new OperatorError(
        400,
        `${name} must be an integer between 1 and ${maximum}.`,
        'invalid_argument',
      );
    }
    return Number(raw);
  };
  const page = parse('page', 1, 1_000_000);
  const limit = parse('limit', 20, 100);
  return { page, limit, offset: (page - 1) * limit };
}

export function dryRun(body: Record<string, unknown>): boolean {
  if (body.dryRun !== undefined && typeof body.dryRun !== 'boolean') {
    throw new OperatorError(400, 'dryRun must be a boolean.', 'invalid_argument');
  }
  return body.dryRun === true;
}

export function preview<
  const Action extends string,
  const Target extends string | Record<string, unknown>,
  const Details extends Record<string, unknown> = Record<string, never>,
>(action: Action, target: Target, details: Details = {} as Details) {
  return { ...details, dryRun: true as const, action, target };
}
