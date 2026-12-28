import { PLATFORM_FEATURES, platformFeatureSlug } from '@void/platform';
import { Hono } from 'hono';
import { readBudgetFor } from '../cloudflare-read-budget.ts';
import type { ApiEnv } from '../env.ts';
import {
  changePlatformFeature,
  parsePlatformFeature,
  previewPlatformFeature,
  readPlatformFeatureProjects,
  readPlatformFeatureSettings,
} from '../platform-features.ts';
import { executeAuditedMutation, operatorAuditIntent } from './audit.ts';
import { dryRun, OperatorError, preview, readBody, stringField } from './common.ts';

export const featureOperatorRoutes = new Hono<ApiEnv>();

featureOperatorRoutes.get('/features', async (context) => {
  const db = context.get('db');
  const [{ features, readOnlyReason }, projects] = await Promise.all([
    readPlatformFeatureSettings(db, context.env),
    readPlatformFeatureProjects(db),
  ]);
  return context.json({
    features: features.map(({ name, on }) => ({
      name: platformFeatureSlug(name),
      state: on ? 'on' : 'off',
      projects: projects.get(name)?.length ?? 0,
    })),
    readOnlyReason,
  });
});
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
      return context.json(
        preview('features.set', target, {
          ...details,
          title,
          plural: plural === true,
          cost: cost ?? "billed to the platform's account",
          whenOff,
        }),
      );
    };
    // A refused check is all that is left of an attempt to turn a feature on, so it is logged.
    return change.on
      ? executeAuditedMutation(
          context,
          operatorAuditIntent(`features/${target.feature}/check`, target),
          async () => ({ succeeded: true, response: await respond() }),
        )
      : respond();
  }
  const result = await changePlatformFeature(context.get('db'), context.env, budget, change);
  return context.json({ action: 'features.set', target, ...result });
});
