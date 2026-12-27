import { Hono } from 'hono';
import type { ApiEnv } from '../../env.ts';
import { executeAuditedMutation, operatorAuditIntent } from '../../operator/audit.ts';
import { bindingChange, changeProjectBindings } from '../../project-bindings.ts';
import { renderFateListPage } from '../fate/render.ts';
import { renderOperationError } from '../operation-error.tsx';

const app = new Hono<ApiEnv>();
app.onError(renderOperationError);
app.get('/', (context) => renderFateListPage(context, 'bindings'));
app.post('/:action', async (context) => {
  const change = bindingChange(context.req.param('action'), await context.req.parseBody());
  return executeAuditedMutation(
    context,
    operatorAuditIntent('bindings/' + change.action, change),
    async () => {
      await changeProjectBindings(context.get('db'), context.env, change);
      return { succeeded: true, response: context.redirect('/admin/bindings', 303) };
    },
  );
});
export default app;
