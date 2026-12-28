import { Hono } from 'hono';
import { readBudgetFor } from '../../cloudflare-read-budget.ts';
import { readCustomDomainSetup } from '../../custom-domain-setup.ts';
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
app.get('/custom-domains', (context) => renderFateListPage(context, 'customDomains'));
app.get('/custom-domains/steps', async (context) => {
  const setup = await readCustomDomainSetup(context.env, readBudgetFor(context));
  return context.json({ stepsDone: setup?.stepsDone ?? null });
});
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
