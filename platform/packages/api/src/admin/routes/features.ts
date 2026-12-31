import { Hono } from 'hono';
import type { ApiEnv } from '../../env.ts';
import { respondToFeatureChange } from '../../operator/feature-routes.ts';
import { operatorErrorResponse } from '../../operator/index.ts';
import { renderFateListPage } from '../fate/render.ts';

const app = new Hono<ApiEnv>();
app.onError(operatorErrorResponse);
app.get('/', (context) => renderFateListPage(context, 'features'));
app.post('/:name', (context) => respondToFeatureChange(context, context.req.param('name')));
export default app;
