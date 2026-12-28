import { Hono } from 'hono';
import { readBudgetFor } from '../../cloudflare-read-budget.ts';
import { readCustomDomainSetup } from '../../custom-domain-setup.ts';
import type { ApiEnv } from '../../env.ts';
import { respondToFeatureChange, respondToOriginRepair } from '../../operator/feature-routes.ts';
import { operatorErrorResponse } from '../../operator/index.ts';
import { renderFateListPage } from '../fate/render.ts';

const app = new Hono<ApiEnv>();
app.onError(operatorErrorResponse);
app.get('/', (context) => renderFateListPage(context, 'features'));
app.get('/custom-domains', (context) => renderFateListPage(context, 'customDomains'));
app.get('/custom-domains/steps', async (context) => {
  const setup = await readCustomDomainSetup(context.env, readBudgetFor(context));
  return context.json({ stepsDone: setup && !setup.isNextUnchecked ? setup.stepsDone : null });
});
app.post('/custom-domains/fallback-origin', respondToOriginRepair);
app.post('/:name', (context) => respondToFeatureChange(context, context.req.param('name')));
export default app;
