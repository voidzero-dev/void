import { Hono } from 'hono';
import type { ApiEnv } from '../../env.ts';
import { executeAuditedMutation, operatorAuditIntent } from '../../operator/audit.ts';
import {
  featureTarget,
  previewFeature,
  readFeatureRequest,
  setFeature,
} from '../../operator/feature-routes.ts';
import { operatorErrorResponse } from '../../operator/index.ts';
import { renderFateListPage } from '../fate/render.ts';

const app = new Hono<ApiEnv>();
app.onError(operatorErrorResponse);
app.get('/', (context) => renderFateListPage(context, 'features'));
app.post('/:name', async (context) => {
  const { change, preview } = await readFeatureRequest(context, context.req.param('name'));
  if (preview) {
    return previewFeature(context, change);
  }
  const target = featureTarget(change);
  return executeAuditedMutation(
    context,
    operatorAuditIntent(`features/${target.feature}`, target),
    async () => ({ succeeded: true, response: await setFeature(context, change) }),
  );
});
export default app;
