import { PLAN_EDITABLE_LIMIT_KEYS, parsePlatformPlanId } from '@void/platform/plans';
import { planSecurityCap } from '@void/platform/security-policy';
import { Hono } from 'hono';
import type { Context } from 'hono';
import { planAiLoggingMode } from '../ai-logging-plans.ts';
import { getPlatformCapabilities } from '../capabilities.ts';
import type { ApiEnv } from '../env.ts';
import { OperatorError, readBody } from './common.ts';
import {
  getOperatorPlanCatalog,
  mutateOperatorPlanCatalog,
  syncOperatorPlanCatalog,
  syncSucceeded,
} from './plans.ts';

export const planOperatorRoutes = new Hono<ApiEnv>();

/** Limits an operator can change; the Images limit only while Images is on. */
function editableLimits(context: Context<ApiEnv>) {
  return getPlatformCapabilities(context.env).images === true
    ? PLAN_EDITABLE_LIMIT_KEYS
    : PLAN_EDITABLE_LIMIT_KEYS.filter((key) => key !== 'imageTransformationsPerMonth');
}

planOperatorRoutes.get('/config/plans', async (context) =>
  context.json({
    ...(await getOperatorPlanCatalog(context)),
    editableLimits: editableLimits(context),
  }),
);
planOperatorRoutes.get('/config/plans/:id', async (context) => {
  const { catalog, accounts, aiLogging, securityCaps } = await getOperatorPlanCatalog(context);
  const plan = catalog.plans.find((plan) => plan.id === context.req.param('id'));
  if (!plan) {
    throw new OperatorError(404, 'Plan not found.', 'not_found');
  }
  return context.json({
    catalogRevision: catalog.revision,
    default: catalog.defaultPlanId === plan.id,
    plan,
    editableLimits: editableLimits(context),
    accounts: accounts.find((entry) => entry.planId === plan.id)?.count ?? 0,
    aiLogging: planAiLoggingMode(aiLogging, plan.id),
    aiLoggingPublish: aiLogging.publish
      ? { ...aiLogging.publish, remaining: aiLogging.remaining }
      : null,
    /** Cents, `none` or `inherit` (M27). */
    securityCap: planSecurityCap(securityCaps, plan.id),
  });
});
planOperatorRoutes.post('/config/plans/add', async (context) =>
  context.json(await mutateOperatorPlanCatalog(context, 'add', undefined, await readBody(context))),
);
planOperatorRoutes.post('/config/plans/default', async (context) =>
  context.json(
    await mutateOperatorPlanCatalog(context, 'default', undefined, await readBody(context)),
  ),
);
planOperatorRoutes.post('/config/plans/sync', async (context) => {
  const result = await syncOperatorPlanCatalog(context, await readBody(context));
  return context.json({ ...result, ok: syncSucceeded(result) });
});
for (const action of ['set', 'archive', 'remove', 'reset'] as const) {
  planOperatorRoutes.post(`/config/plans/:id/${action}`, async (context) => {
    let id: string;
    try {
      id = parsePlatformPlanId(context.req.param('id'));
    } catch (error) {
      throw new OperatorError(
        400,
        error instanceof Error ? error.message : 'Invalid plan ID.',
        'invalid_argument',
      );
    }
    return context.json(
      await mutateOperatorPlanCatalog(context, action, id, await readBody(context)),
    );
  });
}
