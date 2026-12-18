import { Hono } from 'hono';
import { apiError } from '../../api-error.ts';
import { authenticateBearer } from '../../auth/bearer.ts';
import { pendingAuthenticationSetup } from '../../auth/bootstrap.ts';
import { readEnabledLoginConnections } from '../../auth/configuration.ts';
import { clearSessionCookie, readSessionCookie } from '../../auth/cookies.ts';
import { ensureLoginSettings, startPlatformLogin } from '../../auth/login.ts';
import { revokeHumanSession } from '../../auth/sessions.ts';
import type { ApiEnv } from '../../env.ts';
import { getPlatformDisplayName } from '../../platform-identity.ts';
import { renderAdminPage } from '../react/server.ts';

const app = new Hono<ApiEnv>();

app.get('/login', async (context) => {
  if (await pendingAuthenticationSetup(context.get('db'))) {
    return context.redirect('/setup');
  }
  const refusal = await ensureLoginSettings(context);
  if (refusal) {
    return refusal;
  }
  const providers = (await readEnabledLoginConnections(context.get('db'))).map(
    ({ configuration }) => ({ id: configuration.id, label: configuration.label }),
  );
  return renderAdminPage(context, 'adminLogin', 'Admin Login', {
    platformName: getPlatformDisplayName(context.env, context.req.url),
    providers,
  });
});

app.get('/login/:provider', (context) =>
  startPlatformLogin(context, 'admin', context.req.param('provider')),
);

// A POST, so another site can't sign an administrator out with a link or image. The admin
// middleware's same-origin check does not run here, so check the origin too.
app.post('/logout', async (context) => {
  // Browsers send Origin with every form POST, so a missing one is not a same-site request.
  if (context.req.header('Origin') !== new URL(context.req.url).origin) {
    return apiError(
      context,
      403,
      'cross_site_request',
      'This sign-out did not come from the admin dashboard. Use its Log out button.',
    );
  }
  const token = readSessionCookie(context, 'admin_token');
  const authentication = token
    ? await authenticateBearer(context.get('db'), token, {
        root: context.env.JWT_SECRET,
        companyIdentity: context.get('companyIdentity'),
      })
    : null;
  if (
    authentication &&
    'principal' in authentication &&
    authentication.principal.kind === 'session'
  ) {
    // Clear the browser cookie even if the session revocation write fails.
    await revokeHumanSession(context.get('db'), authentication.principal.session.id).catch(
      (error: unknown) => console.error('Failed to revoke admin session', error),
    );
  }
  clearSessionCookie(context, 'admin_token');
  return context.redirect('/admin/login', 303);
});

export default app;
