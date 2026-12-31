import { Hono } from 'hono';
import type { ErrorHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { except } from 'hono/combine';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { apiError } from '../api-error.ts';
import { AuthenticationConfigurationError } from '../auth/configuration.ts';
import type { PlatformBusyBody } from '../cloudflare-read-budget.ts';
import type { ApiEnv } from '../env.ts';
import {
  bindingChange,
  changeProjectBindings,
  projectBindingSettings,
} from '../project-bindings.ts';
import { operatorAudit, operatorAuditRoutes } from './audit.ts';
import { authenticationConfigRoutes } from './auth-config.ts';
import { authenticatedSessionRoutes, operatorAuth, operatorSessionRoutes } from './auth.ts';
import { asOperatorError, OperatorError, readBody, dryRun, preview } from './common.ts';
import { customDomainOperatorRoutes } from './custom-domain-routes.ts';
import { emailOperatorRoutes } from './email-routes.ts';
import { featureOperatorRoutes } from './feature-routes.ts';
import { operationsRoutes } from './operations-routes.ts';
import { planOperatorRoutes } from './plans-routes.ts';
import { securityOperatorRoutes } from './security-routes.ts';
import { tenantRoutes } from './tenant-routes.ts';
import { zeroTrustOperatorRoutes } from './zero-trust-routes.ts';

const operatorBodyLimit = (kibibytes: number) =>
  bodyLimit({
    maxSize: kibibytes * 1024,
    onError: (context) =>
      apiError(
        context,
        413,
        'body_too_large',
        `Operator request bodies must not exceed ${kibibytes} KiB.`,
      ),
  });

/** Answers an error as JSON, for the operator API and for requests the admin pages send. */
export const operatorErrorResponse: ErrorHandler<ApiEnv> = (thrown, context) => {
  const error = asOperatorError(thrown);
  if (error instanceof AuthenticationConfigurationError) {
    return apiError(context, error.status as ContentfulStatusCode, error.code, error.message);
  }
  if (error instanceof OperatorError) {
    // A busy platform also says when to retry, like the other capped reads.
    const retryAfter =
      error.code === ('platform_busy' satisfies PlatformBusyBody['error'])
        ? error.details?.retryAfterSeconds
        : undefined;
    if (typeof retryAfter === 'number') {
      context.header('Retry-After', String(retryAfter));
      context.header('Cache-Control', 'no-store');
    }
    return apiError(
      context,
      error.status,
      error.code,
      error.message,
      error.details ? { details: error.details } : undefined,
    );
  }
  console.error('[operator] request failed', error);
  return apiError(
    context,
    500,
    'internal_error',
    'The operator request failed. Inspect platform events before retrying a mutation.',
  );
};

export const operatorApi = new Hono<ApiEnv>();
operatorApi.onError(operatorErrorResponse);
operatorApi.use('*', async (context, next) => {
  context.header('Cache-Control', 'no-store');
  context.header('X-Void-Operator-Api-Version', '1');
  await next();
});
operatorApi.use('*', except('/operator/v1/features/*', operatorBodyLimit(32)));
// Turning a feature off sends the ID of every project that uses it, 20 bytes each in JSON. Void has
// no limit on projects, so this is for 100,000: the D1 databases that Workers Paid includes.
operatorApi.use('/features/*', operatorBodyLimit(2 * 1024));
operatorApi.route('/', operatorSessionRoutes);
operatorApi.use('*', operatorAuth);
operatorApi.route('/', authenticatedSessionRoutes);
operatorApi.use('*', operatorAudit);
operatorApi.route('/', operatorAuditRoutes);
operatorApi.get('/bindings', async (context) =>
  context.json(await projectBindingSettings(context.get('db'), context.env)),
);
operatorApi.post('/bindings/:action', async (context) => {
  const body = await readBody(context);
  const change = bindingChange(context.req.param('action'), body);
  const plan = dryRun(body);
  const result = await changeProjectBindings(context.get('db'), context.env, change, plan);
  return context.json(
    plan ? preview('bindings.' + change.action, change, result) : { ...result, dryRun: false },
  );
});
operatorApi.route('/', tenantRoutes);
operatorApi.route('/', operationsRoutes);
operatorApi.route('/', authenticationConfigRoutes);
operatorApi.route('/', planOperatorRoutes);
operatorApi.route('/', emailOperatorRoutes);
operatorApi.route('/', customDomainOperatorRoutes);
operatorApi.route('/', featureOperatorRoutes);
operatorApi.route('/', zeroTrustOperatorRoutes);
operatorApi.route('/', securityOperatorRoutes);
operatorApi.notFound((context) =>
  apiError(context, 404, 'not_found', 'Unknown operator API endpoint.'),
);
