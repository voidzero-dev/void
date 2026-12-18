import { Hono } from 'hono';
import { apiError } from '../api-error.ts';
import { revokeUserSessions } from '../auth/sessions.ts';
import type { ApiEnv } from '../env.ts';
import { resolvePlanLimits } from '../plans.ts';

const app = new Hono<ApiEnv>()

  .get('/', async (context) => {
    const user = context.get('user');
    const limits = await resolvePlanLimits(context.get('db'), user.plan);
    return context.json({
      id: user.id,
      login: user.login,
      email: user.email,
      provider: user.provider,
      plan: user.plan,
      role: user.role,
      billing_cycle_start: user.billing_cycle_start,
      limits,
    });
  })

  // Only a login session can end every session; deploy and app tokens never reach /me.
  .post('/sessions/revoke', async (context) => {
    if (!context.get('humanSession')) {
      return apiError(context, 401, 'session_required', 'Sign in again to sign out everywhere.');
    }
    await revokeUserSessions(context.get('db'), context.get('user').id);
    return context.json({ ok: true });
  });

export default app;
