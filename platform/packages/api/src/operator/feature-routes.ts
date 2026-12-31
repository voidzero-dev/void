import { PLATFORM_FEATURES, platformFeatureNotice } from '@void/platform';
import { Hono } from 'hono';
import type { Context } from 'hono';
import { readBudgetFor } from '../cloudflare-read-budget.ts';
import type { ApiEnv } from '../env.ts';
import {
  changePlatformFeature,
  parseFeatureConfirmation,
  parsePlatformFeature,
  previewPlatformFeature,
} from '../platform-features.ts';
import type { PlatformFeatureChange } from '../platform-features.ts';
import { executeAuditedMutation, operatorAuditIntent } from './audit.ts';
import { dryRun, OperatorError, preview, readBody, stringField } from './common.ts';

export const featureOperatorRoutes = new Hono<ApiEnv>();

featureOperatorRoutes.post('/features/:name', (context) =>
  respondToFeatureChange(context, context.req.param('name')),
);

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
    const repair = `features/${slug}/repair`;
    // Only the intent: the feature can have changed since the preview.
    const action = change.on && confirmed.current === 'on' ? repair : `features/${slug}`;
    return executeAuditedMutation(context, operatorAuditIntent(action, target), async () => {
      const result = await changePlatformFeature(
        context.get('db'),
        context.env,
        readBudgetFor(context),
        change,
        confirmed,
      );
      return {
        succeeded: true,
        changed: result.changed || result.repaired,
        ...(result.repaired ? { action: repair } : {}),
        response: context.json({ action: 'features.set', target, ...result }),
      };
    });
  }
  const { title, plural, whenOff } = PLATFORM_FEATURES[name];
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
    operatorAuditIntent(`features/${slug}/check`, target),
    respond,
  );
}
