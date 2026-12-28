import { PLATFORM_FEATURES } from '@void/platform';
import { Hono } from 'hono';
import type { Context } from 'hono';
import { readBudgetFor } from '../cloudflare-read-budget.ts';
import type { ApiEnv } from '../env.ts';
import {
  changePlatformFeature,
  parseFeatureConfirmation,
  parsePlatformFeature,
  previewPlatformFeature,
  repairCustomDomains,
} from '../platform-features.ts';
import type { PlatformFeatureChange } from '../platform-features.ts';
import { executeAuditedMutation, operatorAuditIntent } from './audit.ts';
import { dryRun, OperatorError, preview, readBody, stringField } from './common.ts';

export const featureOperatorRoutes = new Hono<ApiEnv>();

featureOperatorRoutes.post('/features/:name', (context) =>
  respondToFeatureChange(context, context.req.param('name')),
);
featureOperatorRoutes.post('/features/custom-domains/fallback-origin', respondToOriginRepair);

/** Set a missing fallback origin while custom domains are on. The setup page sends the same. */
export function respondToOriginRepair(context: Context<ApiEnv>): Promise<Response> {
  return executeAuditedMutation(
    context,
    operatorAuditIntent('features/custom-domains/fallback-origin'),
    async () => {
      const result = await repairCustomDomains(
        context.get('db'),
        context.env,
        readBudgetFor(context),
      );
      return {
        succeeded: true,
        changed: result.repaired,
        response: context.json({ action: 'features.repair', ...result }),
      };
    },
  );
}

/** Make or preview the change that `{ state, dryRun, confirmed }` asks for. The Features page sends the same body. */
export async function respondToFeatureChange(
  context: Context<ApiEnv>,
  slug: string,
): Promise<Response> {
  const body = await readBody(context);
  const name = parsePlatformFeature(slug);
  const state = stringField(body, 'state', { maxLength: 3 });
  if (state !== 'on' && state !== 'off') {
    throw new OperatorError(400, 'state must be on or off.', 'invalid_argument');
  }
  const change: PlatformFeatureChange = { name, on: state === 'on' };
  const target = { feature: slug, state };
  if (!dryRun(body)) {
    const confirmed = parseFeatureConfirmation(body.confirmed);
    return executeAuditedMutation(
      context,
      operatorAuditIntent(`features/${slug}`, target),
      async () => {
        const result = await changePlatformFeature(
          context.get('db'),
          context.env,
          readBudgetFor(context),
          change,
          confirmed,
        );
        return {
          succeeded: true,
          changed: result.changed,
          response: context.json({ action: 'features.set', target, ...result }),
        };
      },
    );
  }
  const { title, plural, cost, whenOff } = PLATFORM_FEATURES[name];
  const respond = async () => {
    const details = await previewPlatformFeature(
      context.get('db'),
      context.env,
      readBudgetFor(context),
      change,
    );
    const response = context.json(
      preview('features.set', target, {
        ...details,
        title,
        plural: plural === true,
        cost: cost ?? "billed to the platform's account",
        whenOff,
      }),
    );
    return { succeeded: true, changed: details.changed, response };
  };
  // A refused check is all that is left of an attempt to turn a feature on, so it is logged.
  return change.on
    ? executeAuditedMutation(
        context,
        operatorAuditIntent(`features/${slug}/check`, target),
        respond,
      )
    : (await respond()).response;
}
