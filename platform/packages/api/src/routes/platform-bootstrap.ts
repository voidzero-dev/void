import { parsePlatformAuthenticationSetup } from '@void/platform';
import { browserPageLead, browserPageStatus } from '@void/platform/browser-page';
import { Hono } from 'hono';
import type { MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { deleteCookie, getCookie } from 'hono/cookie';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { apiError } from '../api-error.ts';
import { platformAccessVerifier } from '../auth/access.ts';
import {
  AUTH_SETUP_PROOF_PREFIX,
  confirmBootstrapIdentity,
  initializeAuthentication,
  isCompletedAuthenticationSetupReplay,
  pendingAuthenticationSetup,
} from '../auth/bootstrap.ts';
import { AuthenticationConfigurationError, readLoginRevision } from '../auth/configuration.ts';
import { writeSessionCookie } from '../auth/cookies.ts';
import { hmacVerifyState } from '../auth/hmac.ts';
import { startBootstrapLogin } from '../auth/login.ts';
import { issueSessionToken } from '../auth/sessions.ts';
import { acceptsBrowserHtml, platformBrowserError, platformBrowserPage } from '../browser-page.ts';
import { escapeHtml } from '../email.ts';
import type { ApiEnv } from '../env.ts';

const app = new Hono<ApiEnv>();
const noStore: MiddlewareHandler<ApiEnv> = async (context, next) => {
  context.header('Cache-Control', 'no-store');
  // Native form submissions need their same-origin Origin header. no-referrer
  // serializes that header as null, while strict-origin hides paths and codes.
  context.header(
    'Referrer-Policy',
    context.req.path === '/setup' ? 'strict-origin' : 'no-referrer',
  );
  await next();
  if (
    context.req.path.startsWith('/auth/bootstrap') &&
    acceptsBrowserHtml(context) &&
    context.res.status >= 400 &&
    context.res.headers.get('Content-Type')?.includes('application/json')
  ) {
    context.res = platformBrowserError(
      context,
      'Administrator setup failed',
      'The setup request could not be verified. Resume setup from the installing CLI.',
      context.res.status as ContentfulStatusCode,
    );
  }
};
for (const path of [
  '/setup',
  '/auth/bootstrap',
  '/auth/bootstrap/*',
  '/internal/platform/auth-initialize',
]) {
  app.use(path, noStore);
}
app.onError((error, context) => {
  if (error instanceof AuthenticationConfigurationError) {
    if (acceptsBrowserHtml(context)) {
      return platformBrowserError(
        context,
        'Administrator setup failed',
        error.message,
        error.status as ContentfulStatusCode,
      );
    }
    return apiError(context, error.status as ContentfulStatusCode, error.code, error.message);
  }
  if (acceptsBrowserHtml(context)) {
    return platformBrowserError(
      context,
      'Administrator setup failed',
      'Platform administrator setup failed. Resume setup from the installing CLI.',
      500,
    );
  }
  return apiError(
    context,
    500,
    'setup_failed',
    'Platform administrator setup failed. Resume setup from the installing CLI.',
  );
});

app.post(
  '/internal/platform/auth-initialize',
  bodyLimit({ maxSize: 256 * 1024 }),
  async (context) => {
    const secret = context.env.PLATFORM_AUTH_SETUP_TOKEN;
    const installationId = context.env.PLATFORM_INSTALLATION_ID;
    if (!secret || !installationId) {
      return apiError(context, 404, 'not_found', 'This platform endpoint does not exist.');
    }
    const signature = context.req.header('X-Void-Auth-Setup');
    if (!signature || context.req.header('Content-Type')?.split(';')[0] !== 'application/json') {
      return apiError(
        context,
        403,
        'setup_authority_required',
        'Send the signed authentication setup as an application/json request.',
      );
    }
    const body = await context.req.text();
    if (
      !(await hmacVerifyState(
        `${AUTH_SETUP_PROOF_PREFIX}\n${installationId}\n${body}`,
        signature,
        secret,
      ))
    ) {
      return apiError(
        context,
        403,
        'invalid_setup_authority',
        'The authentication setup signature is not valid for this installation.',
      );
    }
    let input: unknown;
    try {
      input = JSON.parse(body);
    } catch {
      return apiError(
        context,
        400,
        'invalid_setup_body',
        'The authentication setup body must be valid JSON.',
      );
    }
    let setup;
    try {
      setup = parsePlatformAuthenticationSetup(input);
    } catch {
      return apiError(
        context,
        400,
        'invalid_setup_body',
        'Verify the authentication setup fields.',
      );
    }
    const completedReplay = await isCompletedAuthenticationSetupReplay(context.get('db'), setup);
    if (setup.protection && !completedReplay) {
      try {
        await platformAccessVerifier.verify(
          context.req.url,
          context.req.header('Cf-Access-Jwt-Assertion'),
          setup.protection,
        );
      } catch {
        return apiError(
          context,
          403,
          'access_verification_required',
          'Verify Access protection for the setup request before initializing authentication.',
        );
      }
    }
    return context.json(
      await initializeAuthentication(
        context.get('db'),
        context.env,
        setup,
        new URL(context.req.url).origin,
      ),
    );
  },
);

app.get('/setup', async (context) => {
  const pending = await pendingAuthenticationSetup(context.get('db'));
  if (!pending) {
    return context.redirect('/admin/login');
  }
  const revision = await readLoginRevision(context.get('db'), pending.connection_id, 1);
  if (Date.parse(pending.expires_at) <= Date.now()) {
    return platformBrowserPage(
      context,
      'Setup code expired',
      browserPageStatus('error') +
        browserPageLead(
          'Setup code expired',
          'Generate a new code from the computer you used to install the platform.',
        ) +
        '<pre><code>void platform repair ' +
        escapeHtml(pending.installation_id) +
        '</code></pre>' +
        '<p class="void-auth-note">If installation was interrupted, resume the original install command instead.</p>',
      410,
    );
  }
  return platformBrowserPage(
    context,
    'Set up administrator',
    browserPageLead(
      'Set up your administrator',
      'Enter the setup code printed by the installer. You’ll sign in and review the account before it becomes the first administrator.',
    ) +
      '<form class="void-auth-form" method="post" action="/auth/bootstrap"><label for="setup-code">Setup code</label><input id="setup-code" name="code" type="password" autocomplete="one-time-code" placeholder="Enter your setup code" required><button class="void-auth-button void-auth-button-primary" type="submit">Continue with ' +
      escapeHtml(revision?.configuration.label ?? pending.connection_id) +
      '</button></form>',
  );
});

app.post('/auth/bootstrap', bodyLimit({ maxSize: 4096 }), async (context) => {
  if (context.req.header('Origin') !== new URL(context.req.url).origin) {
    return apiError(
      context,
      403,
      'invalid_origin',
      'Submit administrator setup from this platform. Reload the setup page and try again.',
    );
  }
  const body = await context.req.parseBody();
  return startBootstrapLogin(context, typeof body.code === 'string' ? body.code.trim() : '');
});
app.post('/auth/bootstrap/confirm', bodyLimit({ maxSize: 4096 }), async (context) => {
  if (context.req.header('Origin') !== new URL(context.req.url).origin) {
    return apiError(
      context,
      403,
      'invalid_origin',
      'Submit administrator setup from this platform. Reload the setup page and try again.',
    );
  }
  const body = await context.req.parseBody();
  if (body.confirm !== 'yes') {
    return apiError(
      context,
      400,
      'confirmation_required',
      'Confirm the administrator account to continue.',
    );
  }
  const proof = getCookie(context, 'void_bootstrap_confirm') ?? '';
  const result = await confirmBootstrapIdentity(
    context.get('db'),
    context.env,
    proof,
    context.get('companyIdentity'),
  );
  deleteCookie(context, 'void_bootstrap_confirm', { path: '/auth/bootstrap/confirm' });
  const token = await issueSessionToken(context.get('db'), result.session.id);
  if (!token) {
    throw new Error('The new administrator session already has a bearer.');
  }
  writeSessionCookie(
    context,
    'admin_token',
    token,
    Math.max(0, Math.floor((Date.parse(result.session.expires_at) - Date.now()) / 1000)),
  );
  return context.redirect('/admin/');
});
export default app;
