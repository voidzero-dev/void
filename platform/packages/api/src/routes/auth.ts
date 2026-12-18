import { Hono } from 'hono';
import type { Context } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { apiError } from '../api-error.ts';
import { authenticateBearer } from '../auth/bearer.ts';
import { AuthenticationConfigurationError } from '../auth/configuration.ts';
import {
  startPlatformLogin,
  completePlatformLogin,
  startLoginTest,
  createLoginTestLaunch,
  confirmIdentityLink,
} from '../auth/login.ts';
import {
  CLI_CODE_CHALLENGE_METHOD,
  createCodeChallenge,
  isValidCodeVerifier,
} from '../auth/pkce.ts';
import { issueSessionToken, revokeHumanSession } from '../auth/sessions.ts';
import { acceptsBrowserHtml, platformBrowserError } from '../browser-page.ts';
export { isAllowedRedirect } from '../auth/redirects.ts';
import { consumeAuthCode, consumeCliAuthCode } from '../db.ts';
import type { ApiEnv } from '../env.ts';
import { authMiddleware, bearerRefused } from '../middleware/auth.ts';

const app = new Hono<ApiEnv>();
app.use('*', async (context, next) => {
  context.header('Cache-Control', 'no-store');
  context.header('Referrer-Policy', 'no-referrer');
  await next();
  // Only browser navigation gets a presentation layer; API error bodies stay JSON.
  if (
    ['/auth/login', '/auth/callback', '/auth/link/confirm'].includes(context.req.path) &&
    acceptsBrowserHtml(context) &&
    context.res.status >= 400 &&
    context.res.headers.get('Content-Type')?.includes('application/json')
  ) {
    const body = (await context.res
      .clone()
      .json()
      .catch(() => null)) as { error?: string } | null;
    const [title, message] =
      body?.error === 'invalid_oauth_state'
        ? ['Your sign-in link expired', 'Start a new sign-in to continue.']
        : [
            'Login failed',
            'Login could not be completed. Start a new sign-in or contact your platform administrator.',
          ];
    context.res = platformBrowserError(context, title, message, context.res.status as 400);
  }
});
app.get('/test', (context) => startLoginTest(context));
app.get('/link', (context) => startLoginTest(context, 'link'));
app.post('/link/confirm', confirmIdentityLink);
app.post('/link', authMiddleware, async (context) => {
  const session = context.get('humanSession');
  if (!session) {
    return apiError(
      context,
      401,
      'reauthentication_required',
      'Sign in again before linking another login method.',
    );
  }
  const body = await context.req.json<{ connectionId?: unknown }>().catch(() => null);
  if (typeof body?.connectionId !== 'string') {
    return apiError(
      context,
      400,
      'invalid_request',
      'Send the connectionId of the login method to link.',
    );
  }
  try {
    const launch = await createLoginTestLaunch(
      context,
      {
        userId: context.get('user').id,
        sessionId: session.id,
        audience: 'api',
        companyIdentity: context.get('companyIdentity'),
      },
      body.connectionId,
      'link',
    );
    return context.json(launch);
  } catch (error) {
    if (error instanceof AuthenticationConfigurationError) {
      return apiError(context, error.status as ContentfulStatusCode, error.code, error.message);
    }
    throw error;
  }
});

// GET /auth/login?redirect=http://localhost:PORT/callback&provider=<connection id>
app.get('/login', (context) => startPlatformLogin(context, 'login'));

// GET /auth/callback?code=...&state=platform.<id>
app.get('/callback', async (context) => {
  if (context.req.query('state')?.startsWith('platform.')) {
    return completePlatformLogin(context);
  }
  return apiError(
    context,
    400,
    'invalid_oauth_state',
    'This sign-in has expired or was not started here. Start a new sign-in to continue.',
  );
});

// POST /auth/exchange — single-use dashboard code → the session's bearer
app.post('/exchange', async (context) => {
  const { code } = await context.req.json<{ code?: unknown }>().catch(() => ({ code: undefined }));
  if (typeof code !== 'string' || !code) {
    return apiError(context, 400, 'auth_code_required', 'Send the sign-in code to exchange.');
  }
  const db = context.get('db');
  const token = await redeemSession(context, await consumeAuthCode(db, code));
  if (!token) {
    return apiError(
      context,
      400,
      'invalid_auth_code',
      'This sign-in code is invalid or has expired. Start a new sign-in.',
    );
  }
  return context.json({ token });
});

// POST /auth/cli/token — single-use CLI code + PKCE verifier → the session's bearer
app.post('/cli/token', async (context) => {
  const body = await context.req.json<{
    code?: unknown;
    state?: unknown;
    code_verifier?: unknown;
  }>();

  if (
    typeof body.code !== 'string' ||
    typeof body.state !== 'string' ||
    !isValidCodeVerifier(body.code_verifier)
  ) {
    return apiError(
      context,
      400,
      'invalid_request',
      'Send the code, state and code_verifier from the sign-in callback.',
    );
  }

  const codeChallenge = await createCodeChallenge(body.code_verifier);
  const db = context.get('db');
  const sessionId = await consumeCliAuthCode(
    db,
    body.code,
    body.state,
    codeChallenge,
    CLI_CODE_CHALLENGE_METHOD,
  );
  const token = await redeemSession(context, sessionId);
  if (!token) {
    return apiError(
      context,
      400,
      'invalid_auth_code',
      'This sign-in code is invalid or has expired. Start a new sign-in.',
    );
  }
  return context.json({ token });
});

// POST /auth/logout — end the presented session and its operator and link sessions
app.post('/logout', async (context) => {
  const header = context.req.header('Authorization');
  if (!header?.startsWith('Bearer ')) {
    return apiError(context, 401, 'unauthorized', 'Send the session to end as a bearer token.');
  }
  const authentication = await authenticateBearer(context.get('db'), header.slice(7), {
    root: context.env.JWT_SECRET,
    companyIdentity: context.get('companyIdentity'),
  });
  if ('refusal' in authentication) {
    // An ended session is already signed out.
    return authentication.refusal.reason === 'session-ended'
      ? context.json({ ok: true })
      : bearerRefused(context, authentication.refusal);
  }
  if (authentication.principal.kind !== 'session') {
    return apiError(
      context,
      400,
      'not_a_session',
      'Project credentials are revoked with void project token revoke, not logout.',
    );
  }
  await revokeHumanSession(context.get('db'), authentication.principal.session.id);
  return context.json({ ok: true });
});

/** Issue the bearer of a session an auth code named, if the session is still live. */
async function redeemSession(
  context: Context<ApiEnv>,
  sessionId: string | null,
): Promise<string | null> {
  if (!sessionId) {
    return null;
  }
  const db = context.get('db');
  const token = await issueSessionToken(db, sessionId);
  if (!token) {
    return null;
  }
  const authentication = await authenticateBearer(db, token, {
    root: context.env.JWT_SECRET,
    companyIdentity: context.get('companyIdentity'),
  });
  return 'principal' in authentication ? token : null;
}

export default app;
