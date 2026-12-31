import { PLATFORM_FEATURES, platformFeatureNotice, platformFeatureSlug } from '@void/platform';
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
    const { title, plural, whenOff } = PLATFORM_FEATURES[name];
    const respond = async () => {
      const details = await previewPlatformFeature(context.get('db'), context.env, budget, change);
      const response = context.json(
        preview('features.set', target, {
          ...details,
          title,
          plural: plural === true,
          ...platformFeatureNotice(name),
          whenOff,
        }),
      );
      // Turning a feature off checks nothing outside the platform, so only its refusal is worth logging.
      return { succeeded: true, changed: change.on && details.changed, response };
    };
    // A refused preview is all that is left of an attempt to change a feature, so it is logged.
    return executeAuditedMutation(
      context,
      operatorAuditIntent(`features/${target.feature}/check`, target),
      respond,
    );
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
