import { PLATFORM_FEATURES, platformFeatureSlug } from '@void/platform';
import { Hono } from 'hono';
import type { Context } from 'hono';
import { readBudgetFor } from '../cloudflare-read-budget.ts';
import type { ApiEnv } from '../env.ts';
import {
  changePlatformFeature,
  parsePlatformFeature,
  previewPlatformFeature,
  readPlatformFeatureProjects,
  readPlatformFeatureSettings,
} from '../platform-features.ts';
import type { PlatformFeatureChange } from '../platform-features.ts';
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
  const request = await readFeatureRequest(context, context.req.param('name'));
  return request.preview
    ? previewFeature(context, request.change)
    : setFeature(context, request.change);
});

/** The change that `{ state, dryRun }` asks for. The Features page sends the same body. */
export async function readFeatureRequest(
  context: Context<ApiEnv>,
  slug: string,
): Promise<{ change: PlatformFeatureChange; preview: boolean }> {
  const body = await readBody(context);
  const name = parsePlatformFeature(slug);
  const state = stringField(body, 'state', { maxLength: 3 });
  if (state !== 'on' && state !== 'off') {
    throw new OperatorError(400, 'state must be on or off.', 'invalid_argument');
  }
  return { change: { name, on: state === 'on' }, preview: dryRun(body) };
}

/** How the audit log and the responses name a change. */
export function featureTarget({ name, on }: PlatformFeatureChange) {
  return { feature: platformFeatureSlug(name), state: on ? 'on' : 'off' };
}

export async function previewFeature(
  context: Context<ApiEnv>,
  change: PlatformFeatureChange,
): Promise<Response> {
  const target = featureTarget(change);
  const { title, plural, cost, whenOff } = PLATFORM_FEATURES[change.name];
  const respond = async () => {
    const details = await previewPlatformFeature(
      context.get('db'),
      context.env,
      readBudgetFor(context),
      change,
    );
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

export async function setFeature(
  context: Context<ApiEnv>,
  change: PlatformFeatureChange,
): Promise<Response> {
  const result = await changePlatformFeature(
    context.get('db'),
    context.env,
    readBudgetFor(context),
    change,
  );
  return context.json({ action: 'features.set', target: featureTarget(change), ...result });
}
