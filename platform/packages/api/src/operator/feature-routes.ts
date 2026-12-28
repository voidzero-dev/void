import { PLATFORM_FEATURES, platformFeatureSlug } from '@void/platform';
import { Hono } from 'hono';
import { readBudgetFor } from '../cloudflare-read-budget.ts';
import type { ApiEnv } from '../env.ts';
import {
  changePlatformFeature,
  parseFeatureConfirmation,
  parsePlatformFeature,
  previewPlatformFeature,
} from '../platform-features.ts';
import { executeAuditedMutation, operatorAuditIntent } from './audit.ts';
import { dryRun, OperatorError, preview, readBody, stringField } from './common.ts';

export const featureOperatorRoutes = new Hono<ApiEnv>();

featureOperatorRoutes.post('/features/:name', async (context) => {
  const body = await readBody(context);
  const name = parsePlatformFeature(context.req.param('name'));
  const state = stringField(body, 'state', { maxLength: 3 });
  if (state !== 'on' && state !== 'off') {
    throw new OperatorError(400, 'state must be on or off.', 'invalid_argument');
  }
  const change = { name, on: state === 'on' };
  const target = { feature: platformFeatureSlug(name), state };
  const budget = readBudgetFor(context);
  if (dryRun(body)) {
    const { title, plural, cost, whenOff } = PLATFORM_FEATURES[name];
    const respond = async () => {
      const details = await previewPlatformFeature(context.get('db'), context.env, budget, change);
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
          operatorAuditIntent(`features/${target.feature}/check`, target),
          respond,
        )
      : (await respond()).response;
  }
  const confirmed = parseFeatureConfirmation(body.confirmed);
  return executeAuditedMutation(
    context,
    operatorAuditIntent(`features/${target.feature}`, target),
    async () => {
      const result = await changePlatformFeature(
        context.get('db'),
        context.env,
        budget,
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
});
