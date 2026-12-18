import {
  createDeployArtifact,
  deployArtifactDigest,
  validateManifestShape,
} from '@void/deploy-core';
import type { DeployArtifact, DeployManifest } from '@void/deploy-core';
import { browserPageLead, escapeBrowserHtml } from '@void/platform/browser-page';
import { and, eq, gt, isNull, desc, or } from 'drizzle-orm';
import { Hono } from 'hono';
import type { Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { apiError } from '../api-error.ts';
import type { ApiErrorBody } from '../api-error.ts';
import { authenticateBearer } from '../auth/bearer.ts';
import { readAuthSettings, readEnabledLoginConnections } from '../auth/configuration.ts';
import { readSessionCookie, writeSessionCookie } from '../auth/cookies.ts';
import type { OAuthRequestData, OAuthSession, OAuthScope } from '../auth/oauth-types.ts';
import {
  activeOAuthClient,
  activeOAuthGrant,
  authenticateOAuthClient,
  hasLiveRefreshToken,
  oauthBearer,
  OAuthError,
} from '../auth/oauth.ts';
import { createCodeChallenge, isValidCodeVerifier } from '../auth/pkce.ts';
import { issueProjectCredential } from '../auth/project-credentials.ts';
import { hashLoginProof, randomLoginProof } from '../auth/proofs.ts';
import { issueSessionToken } from '../auth/sessions.ts';
import { platformBrowserPage, platformBrowserError } from '../browser-page.ts';
import { getPlatformCapabilities } from '../capabilities.ts';
import { consumeCliAuthCode, getProjectBySlug } from '../db.ts';
import type { DbOrTx } from '../db.ts';
import { isDevBypass } from '../env.ts';
import type { ApiEnv } from '../env.ts';
import { MAX_SLUG_LENGTH } from '../project-names.ts';
import { oauthClients, oauthGrants, oauthRefreshTokens, oauthRequests } from '../schema.ts';
import previews from './previews.ts';
import { createUserProject } from './projects.ts';

const app = new Hono<ApiEnv>();
const FLOW_SECONDS = 300;
const TOKEN_SECONDS = 3600;
const browserCookie = 'void_oauth_browser';
const until = (seconds: number) => new Date(Date.now() + seconds * 1000).toISOString();
const h = escapeBrowserHtml;
export function oauthMetadata(context: Context<ApiEnv>) {
  const issuer = origin(context);
  return context.json({
    issuer,
    authorization_endpoint: issuer + '/oauth/authorize',
    token_endpoint: issuer + '/oauth/token',
    revocation_endpoint: issuer + '/oauth/revoke',
    userinfo_endpoint: issuer + '/oauth/userinfo',
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    scopes_supported: ['profile', 'deploy:approve', 'preview:deploy'],
    token_endpoint_auth_methods_supported: ['client_secret_basic'],
    revocation_endpoint_auth_methods_supported: ['client_secret_basic'],
    code_challenge_methods_supported: ['S256'],
  });
}
/** What a publish approval lets the artifact create or use, named for the approving user. */
function approvalResources(manifest: DeployManifest): Array<string> {
  return [
    ...Object.keys(manifest.bindings),
    ...(manifest.workflows?.length ? ['workflows'] : []),
    ...(manifest.sandbox ? ['sandbox'] : []),
    ...(manifest.live ? ['live'] : []),
  ];
}

function origin(context: Context<ApiEnv>) {
  if (!context.env.AUTH_REDIRECT_URI) {
    throw new OAuthError('server_error', 'The platform authentication URL is not configured.');
  }
  return new URL(context.env.AUTH_REDIRECT_URI).origin;
}
function cookieOptions(context: Context<ApiEnv>, maxAge: number) {
  return {
    httpOnly: true,
    secure: !isDevBypass(context.env),
    sameSite: 'Lax' as const,
    path: '/oauth',
    maxAge,
  };
}
async function userSession(context: Context<ApiEnv>): Promise<OAuthSession | null> {
  const token = readSessionCookie(context, 'void_oauth_user');
  const authentication = token
    ? await authenticateBearer(context.get('db'), token, {
        root: context.env.JWT_SECRET,
        companyIdentity: context.get('companyIdentity'),
      })
    : null;
  if (
    !authentication ||
    !('principal' in authentication) ||
    authentication.principal.kind !== 'session' ||
    authentication.principal.session.audience !== 'api'
  ) {
    return null;
  }
  const { session, user } = authentication.principal;
  context.set('user', user);
  return {
    sub: user.id,
    sid: session.id,
    aud: 'api',
    exp: Math.floor(Date.parse(session.expires_at) / 1000),
    companyIdentity: context.get('companyIdentity'),
  };
}
function requireBrowserOrigin(context: Context<ApiEnv>) {
  const expected = origin(context);
  const requestOrigin = new URL(context.req.url).origin;
  // Wrangler's local proxy strips the port from same-origin browser headers.
  const localProxy = isDevBypass(context.env) && new URL(requestOrigin).hostname === 'localhost';
  if (
    context.req.header('Origin') !== expected &&
    !(localProxy && context.req.header('Origin') === requestOrigin)
  ) {
    throw new OAuthError('access_denied', 'Invalid request origin.', 403);
  }
}
async function browserRequest(context: Context<ApiEnv>, id: string) {
  const [request] = await context
    .get('db')
    .select()
    .from(oauthRequests)
    .where(and(eq(oauthRequests.id, id), gt(oauthRequests.expires_at, new Date().toISOString())));
  const proof = getCookie(context, browserCookie);
  if (!request || !proof || request.browser_hash !== (await hashLoginProof(proof))) {
    throw new OAuthError(
      'access_denied',
      'This request expired. Start again from the application.',
      403,
    );
  }
  return request;
}
function validateAuthorization(
  client: typeof oauthClients.$inferSelect,
  redirect: unknown,
  state: unknown,
  challenge: unknown,
  local: boolean,
) {
  if (
    typeof redirect !== 'string' ||
    !client.redirect_uris.includes(redirect) ||
    (!redirect.startsWith('https:') && !local) ||
    typeof state !== 'string' ||
    state.length < 16 ||
    state.length > 256 ||
    typeof challenge !== 'string' ||
    !/^[A-Za-z0-9_-]{43}$/.test(challenge)
  ) {
    throw new OAuthError(
      'invalid_request',
      'An exact registered redirect URL, state, and S256 PKCE challenge are required.',
    );
  }
  return { redirectUri: redirect, state, challenge };
}
async function newRequest(
  context: Context<ApiEnv>,
  clientId: string | null,
  data: OAuthRequestData,
  bindBrowser: boolean,
) {
  const proof = randomLoginProof();
  const [request] = await context
    .get('db')
    .insert(oauthRequests)
    .values({
      id: crypto.randomUUID(),
      client_id: clientId,
      browser_hash: bindBrowser ? await hashLoginProof(proof) : '',
      data,
      expires_at: until(FLOW_SECONDS),
    })
    .returning();
  if (bindBrowser) {
    setCookie(context, browserCookie, proof, cookieOptions(context, FLOW_SECONDS));
  }
  return request;
}
async function loginPage(context: Context<ApiEnv>, id: string) {
  const settings = await readAuthSettings(context.get('db'));
  const capabilities = getPlatformCapabilities(context.env);
  const methods = settings
    ? (await readEnabledLoginConnections(context.get('db'))).map(({ configuration }) => ({
        id: configuration.id,
        label: configuration.label,
      }))
    : [
        ...(capabilities.githubOAuth ? [{ id: 'github', label: 'GitHub' }] : []),
        ...(capabilities.googleOAuth ? [{ id: 'google', label: 'Google' }] : []),
      ];
  return platformBrowserPage(
    context,
    'Sign in to Void',
    browserPageLead('Sign in to Void', 'Choose your platform login method.') +
      '<div class="void-auth-actions">' +
      methods
        .map(
          (method) =>
            `<a class="void-auth-button void-auth-button-primary" href="/oauth/login?request=${h(id)}&amp;provider=${h(encodeURIComponent(method.id))}">${h(method.label)}</a>`,
        )
        .join('') +
      '</div>',
  );
}
async function consentPage(context: Context<ApiEnv>, request: typeof oauthRequests.$inferSelect) {
  const session = await userSession(context);
  if (!session) {
    return loginPage(context, request.id);
  }
  if (request.data.kind === 'connections') {
    return context.redirect('/oauth/connections');
  }
  const clientId = request.client_id;
  if (!clientId) {
    throw new OAuthError('invalid_request', 'The application for this request is unavailable.');
  }
  const client = await activeOAuthClient(context.get('db'), clientId);
  if (request.data.kind === 'deployment') {
    const { grantId } = request.data;
    if (!grantId) {
      throw new OAuthError('invalid_request', 'The original deployment grant is unavailable.');
    }
    const { grant } = await activeOAuthGrant(
      context.get('db'),
      grantId,
      context.get('companyIdentity'),
    );
    if (grant.user_id !== session.sub) {
      throw new OAuthError(
        'access_denied',
        'Sign in with the account that started this publish.',
        403,
      );
    }
  }
  const deploy = request.data.kind === 'deployment';
  const details = deploy
    ? `Publish ${request.data.checkpoint} to ${request.data.slug}. This approval permits one deployment of the prepared artifact. Published code can use the project’s existing secrets and resources.`
    : request.data.scopes?.includes('preview:deploy')
      ? 'Read your user ID and username, and build private previews with separate resources and no production secrets. Production publishing still requires your approval for each artifact.'
      : 'Read your user ID and username. Project access requires separate approval for each publish.';
  const { artifact, artifactDigest } = request.data;
  if (artifact && !artifactDigest) {
    throw new OAuthError('invalid_request', 'The deployment artifact digest is unavailable.');
  }
  const summary =
    artifact && artifactDigest
      ? `<p>Resources: ${h(approvalResources(artifact.manifest).join(', ') || 'none')}. ${Object.keys(artifact.assetManifest).length} assets; ${request.data.workerModules?.length ?? 0} Worker modules.</p><details><summary>Deployment details</summary><pre>${h(JSON.stringify(artifact.manifest, null, 2))}</pre><p>Artifact: ${h(artifactDigest)}</p></details>`
      : '';
  // Chrome makes same-origin form Origin opaque under no-referrer. Keep the
  // strict Origin check while suppressing referrers to every external client.
  context.header('Referrer-Policy', 'same-origin');
  return platformBrowserPage(
    context,
    deploy ? 'Approve publish' : 'Connect application',
    browserPageLead(
      deploy ? 'Approve publish' : 'Connect application',
      `${client.name} by ${client.operator}`,
    ) +
      `<p>${h(new URL(request.data.redirectUri).origin)}</p><p>Signed in as ${h(context.get('user').login)}.</p><p>${h(details)}</p>${summary}<form class="void-auth-actions" method="post" action="/oauth/approve"><input type="hidden" name="request" value="${h(request.id)}"><button class="void-auth-button void-auth-button-primary" name="decision" value="approve">${deploy ? 'Approve publish' : 'Connect'}</button><button class="void-auth-button" name="decision" value="deny">Cancel</button></form>`,
  );
}
app.use('*', async (context, next) => {
  context.header('Cache-Control', 'no-store');
  context.header('Pragma', 'no-cache');
  context.header('Referrer-Policy', 'no-referrer');
  await next();
});
app.use('*', (context, next) =>
  context.req.path.startsWith('/oauth/preview-serve/')
    ? next()
    : bodyLimit({
        maxSize: ['/oauth/deployment-requests', '/oauth/preview-deployment-requests'].includes(
          context.req.path,
        )
          ? 48 * 1024 * 1024
          : 32_768,
      })(
        // oxlint-disable-next-line typescript/no-unsafe-argument -- Hono's body-limit middleware does not read inferred route input.
        context,
        next,
      ),
);
app.onError((error, context) =>
  error instanceof OAuthError
    ? context.req.header('Accept')?.includes('text/html')
      ? platformBrowserError(context, 'Authorization failed', error.message, error.status)
      : // RFC 6749 clients read `error_description`; Void clients read `message`.
        apiError(context, error.status, error.code, error.message, {
          error_description: error.message,
        })
    : platformBrowserError(
        context,
        'Authorization failed',
        'Start again from the application.',
        400,
      ),
);

app.get('/authorize', async (context) => {
  const id = context.req.query('request');
  if (id) {
    const [pending] = await context
      .get('db')
      .select()
      .from(oauthRequests)
      .where(
        and(
          eq(oauthRequests.id, id),
          gt(oauthRequests.expires_at, new Date().toISOString()),
          isNull(oauthRequests.approved_at),
        ),
      );
    if (!pending) {
      throw new OAuthError('invalid_request', 'This request expired.');
    }
    if (!pending.browser_hash) {
      const proof = randomLoginProof();
      const [bound] = await context
        .get('db')
        .update(oauthRequests)
        .set({ browser_hash: await hashLoginProof(proof) })
        .where(and(eq(oauthRequests.id, id), eq(oauthRequests.browser_hash, '')))
        .returning();
      if (!bound) {
        throw new OAuthError('invalid_request', 'This request has already been opened.');
      }
      setCookie(context, browserCookie, proof, cookieOptions(context, FLOW_SECONDS));
      return consentPage(context, bound);
    }
    return consentPage(context, await browserRequest(context, id));
  }
  if (
    context.req.query('response_type') !== 'code' ||
    context.req.query('code_challenge_method') !== 'S256'
  ) {
    throw new OAuthError(
      'invalid_request',
      'Use the authorization code flow with profile scope and S256 PKCE.',
    );
  }
  const client = await activeOAuthClient(context.get('db'), context.req.query('client_id') ?? '');
  const scopes = (context.req.query('scope') ?? '').split(' ') as Array<OAuthScope>;
  if (
    !scopes.includes('profile') ||
    new Set(scopes).size !== scopes.length ||
    scopes.some(
      (scope) => !['profile', 'preview:deploy'].includes(scope) || !client.scopes.includes(scope),
    )
  ) {
    throw new OAuthError(
      'invalid_scope',
      'Request only enabled identity and private preview permissions.',
    );
  }
  const { redirectUri, state, challenge } = validateAuthorization(
    client,
    context.req.query('redirect_uri'),
    context.req.query('state'),
    context.req.query('code_challenge'),
    isDevBypass(context.env),
  );
  return consentPage(
    context,
    await newRequest(
      context,
      client.id,
      { kind: 'profile', scopes, redirectUri, state, challenge },
      true,
    ),
  );
});

app.get('/login', async (context) => {
  const request = await browserRequest(context, context.req.query('request') ?? '');
  const verifier = randomLoginProof();
  await context
    .get('db')
    .update(oauthRequests)
    .set({ data: { ...request.data, loginVerifier: verifier } })
    .where(eq(oauthRequests.id, request.id));
  const callback = new URL('/oauth/login/callback', origin(context));
  callback.searchParams.set('state', request.id);
  const target = new URL('/auth/login', origin(context));
  target.searchParams.set('redirect', callback.href);
  target.searchParams.set('provider', context.req.query('provider') ?? '');
  target.searchParams.set('code_challenge', await createCodeChallenge(verifier));
  target.searchParams.set('code_challenge_method', 'S256');
  return context.redirect(target.href);
});

app.get('/login/callback', async (context) => {
  const request = await browserRequest(context, context.req.query('state') ?? '');
  const code = context.req.query('code');
  if (!request.data.loginVerifier || !code) {
    throw new OAuthError('invalid_request', 'Sign-in expired.');
  }
  const sessionId = await consumeCliAuthCode(
    context.get('db'),
    code,
    request.id,
    await createCodeChallenge(request.data.loginVerifier),
    'S256',
  );
  const token = sessionId ? await issueSessionToken(context.get('db'), sessionId) : null;
  const authentication = token
    ? await authenticateBearer(context.get('db'), token, {
        root: context.env.JWT_SECRET,
        companyIdentity: context.get('companyIdentity'),
      })
    : null;
  if (
    !token ||
    !authentication ||
    !('principal' in authentication) ||
    authentication.principal.kind !== 'session'
  ) {
    throw new OAuthError('access_denied', 'Sign-in expired.', 401);
  }
  const sessionSeconds = Math.floor(
    (Date.parse(authentication.principal.session.expires_at) - Date.now()) / 1000,
  );
  writeSessionCookie(context, 'void_oauth_user', token, Math.min(TOKEN_SECONDS, sessionSeconds));
  const { loginVerifier: _verifier, ...data } = request.data;
  await context
    .get('db')
    .update(oauthRequests)
    .set({ data })
    .where(eq(oauthRequests.id, request.id));
  return context.redirect('/oauth/authorize?request=' + request.id);
});

app.post('/approve', async (context) => {
  requireBrowserOrigin(context);
  const body = await context.req.parseBody();
  const request = await browserRequest(context, String(body.request ?? ''));
  const session = await userSession(context);
  if (!session || request.data.kind === 'connections') {
    throw new OAuthError('access_denied', 'Sign in again.', 401);
  }
  const clientId = request.client_id;
  if (!clientId) {
    throw new OAuthError('invalid_request', 'The application for this request is unavailable.');
  }
  const code = randomLoginProof();
  const checkGrant = async (db: DbOrTx, lock = false) => {
    const client = await activeOAuthClient(db, clientId, lock);
    if (
      request.data.kind === 'profile' &&
      request.data.scopes?.some((scope) => !client.scopes.includes(scope))
    ) {
      throw new OAuthError('invalid_scope', 'The requested permission is no longer enabled.', 403);
    }
    if (request.data.kind === 'deployment') {
      const { grantId } = request.data;
      if (!grantId) {
        throw new OAuthError('invalid_request', 'The original deployment grant is unavailable.');
      }
      const { grant } = await activeOAuthGrant(db, grantId, context.get('companyIdentity'), lock);
      if (
        grant.user_id !== session.sub ||
        grant.client_id !== client.id ||
        !client.scopes.includes('deploy:approve')
      ) {
        throw new OAuthError('access_denied', 'This publish is unavailable.', 403);
      }
    }
    return client;
  };
  const { slug } = request.data;
  let slugTaken: string | undefined;
  if (
    body.decision === 'approve' &&
    request.data.kind === 'deployment' &&
    slug &&
    !request.approved_at &&
    !request.consumed_at
  ) {
    await checkGrant(context.get('db'));
    // Create the project with its own commits and after-response work, outside
    // the approval transaction. The transaction re-reads it and checks ownership.
    if (!(await getProjectBySlug(context.get('db'), slug))) {
      const result = await createUserProject(context, { slug });
      if (!result.ok) {
        const payload = await result.json<ApiErrorBody>();
        if (result.status !== 409) {
          throw new OAuthError('invalid_request', payload.message);
        }
        slugTaken = payload.message;
      }
    }
  }
  await context.get('db').transaction(async (tx) => {
    const client = await checkGrant(tx, true);
    const [locked] = await tx
      .select()
      .from(oauthRequests)
      .where(
        and(
          eq(oauthRequests.id, request.id),
          isNull(oauthRequests.approved_at),
          isNull(oauthRequests.consumed_at),
          gt(oauthRequests.expires_at, new Date().toISOString()),
        ),
      )
      .for('update');
    if (!locked) {
      throw new OAuthError('invalid_request', 'This request was already handled.');
    }
    if (body.decision !== 'approve') {
      await tx
        .update(oauthRequests)
        .set({ consumed_at: new Date().toISOString() })
        .where(eq(oauthRequests.id, request.id));
      return;
    }
    let data = locked.data;
    if (data.kind === 'deployment') {
      const { slug } = data;
      if (!slug) {
        throw new OAuthError('invalid_request', 'The selected project is unavailable.');
      }
      const project = await getProjectBySlug(tx, slug);
      if (!project && slugTaken) {
        throw new OAuthError('invalid_request', slugTaken);
      }
      if (
        !project ||
        project.user_id !== session.sub ||
        project.status !== 'active' ||
        project.preview_client_id
      ) {
        throw new OAuthError('access_denied', 'You must own the selected project.', 403);
      }
      data = { ...data, projectId: project.id };
    } else {
      const grantId = crypto.randomUUID();
      await tx.insert(oauthGrants).values({
        id: grantId,
        client_id: client.id,
        user_id: session.sub,
        session,
        scopes: data.scopes ?? ['profile'],
        token_hash: await hashLoginProof(randomLoginProof()),
        expires_at: new Date(
          Math.min(Date.now() + TOKEN_SECONDS * 1000, session.exp * 1000),
        ).toISOString(),
      });
      data = { ...data, grantId };
    }
    await tx
      .update(oauthRequests)
      .set({
        user_id: session.sub,
        data,
        approved_at: new Date().toISOString(),
        code_hash: await hashLoginProof(code),
        code_expires_at: until(FLOW_SECONDS),
        expires_at: until(data.kind === 'deployment' ? 900 : FLOW_SECONDS),
      })
      .where(eq(oauthRequests.id, request.id));
  });
  const redirect = new URL(request.data.redirectUri);
  redirect.searchParams.set('state', request.data.state);
  if (body.decision === 'approve') {
    redirect.searchParams.set('code', code);
  } else {
    redirect.searchParams.set('error', 'access_denied');
  }
  deleteCookie(context, browserCookie, cookieOptions(context, 0));
  return context.redirect(redirect.href);
});

const revoke = (tx: DbOrTx, grantId: string) =>
  tx
    .update(oauthGrants)
    .set({ revoked_at: new Date().toISOString() })
    .where(eq(oauthGrants.id, grantId));

const invalid = () =>
  new OAuthError('invalid_grant', 'The refresh token is invalid, expired, or was already used.');

// Redeem and rotate a refresh token. Locks follow the documented order and take
// the grant FOR UPDATE before the token row, the same order as the cascade when
// a grant is deleted. A request rejected by a later check (scope, grant,
// session) rolls back and leaves the token usable; only a committed rotation
// marks it used.
async function refreshAccessToken(
  context: Context<ApiEnv>,
  clientId: string,
  form: Record<string, unknown>,
) {
  if (typeof form.refresh_token !== 'string' || !form.refresh_token) {
    throw new OAuthError('invalid_request', 'A refresh token is required.');
  }
  const db = context.get('db');
  // A token's grant, hash and expiry never change, and used_at is set once.
  const [found] = await db
    .select({ token: oauthRefreshTokens, clientId: oauthGrants.client_id })
    .from(oauthRefreshTokens)
    .innerJoin(oauthGrants, eq(oauthGrants.id, oauthRefreshTokens.grant_id))
    .where(eq(oauthRefreshTokens.token_hash, await hashLoginProof(form.refresh_token)));
  if (!found || found.clientId !== clientId || Date.parse(found.token.expires_at) <= Date.now()) {
    throw invalid();
  }
  if (found.token.used_at) {
    // A rotated-out token came back: treat it as stolen and end the grant.
    await revoke(db, found.token.grant_id);
    throw invalid();
  }
  const token = found.token;
  const outcome = await db.transaction(async (tx) => {
    let grant;
    try {
      ({ grant } = await activeOAuthGrant(
        tx,
        token.grant_id,
        context.get('companyIdentity'),
        true,
        true,
      ));
    } catch (error) {
      // RFC 6749 section 5.2: a revoked or unusable grant is invalid_grant.
      if (error instanceof OAuthError && error.code === 'invalid_token') {
        throw new OAuthError('invalid_grant', error.message);
      }
      throw error;
    }
    const [current] = await tx
      .select({ usedAt: oauthRefreshTokens.used_at })
      .from(oauthRefreshTokens)
      .where(eq(oauthRefreshTokens.id, token.id))
      .for('update');
    if (current?.usedAt) {
      // Another request redeemed this token first: the same reuse rule applies.
      await revoke(tx, grant.id);
      return null;
    }
    let scopes = grant.scopes;
    if (typeof form.scope === 'string' && form.scope) {
      const requested = form.scope.split(' ').filter(Boolean) as Array<OAuthScope>;
      if (
        !requested.length ||
        new Set(requested).size !== requested.length ||
        requested.some((scope) => !grant.scopes.includes(scope))
      ) {
        throw new OAuthError(
          'invalid_scope',
          'The requested permission exceeds the granted access.',
        );
      }
      scopes = requested;
    }
    await tx
      .update(oauthRefreshTokens)
      .set({ used_at: new Date().toISOString() })
      .where(eq(oauthRefreshTokens.id, token.id));
    const refreshToken = randomLoginProof();
    await tx.insert(oauthRefreshTokens).values({
      id: crypto.randomUUID(),
      grant_id: grant.id,
      token_hash: await hashLoginProof(refreshToken),
      // Copied unchanged: rotation never extends the family's lifetime.
      expires_at: token.expires_at,
    });
    const accessToken = randomLoginProof();
    const expiresAt = new Date(
      Math.min(Date.now() + TOKEN_SECONDS * 1000, grant.session.exp * 1000),
    ).toISOString();
    await tx
      .update(oauthGrants)
      .set({ token_hash: await hashLoginProof(accessToken), expires_at: expiresAt, scopes })
      .where(eq(oauthGrants.id, grant.id));
    return {
      access_token: accessToken,
      refresh_token: refreshToken,
      token_type: 'Bearer',
      expires_in: Math.max(0, Math.floor((Date.parse(expiresAt) - Date.now()) / 1000)),
      scope: scopes.join(' '),
    };
  });
  if (!outcome) {
    throw invalid();
  }
  return context.json(outcome);
}

app.post('/token', async (context) => {
  const client = await authenticateOAuthClient(
    context.get('db'),
    context.req.header('Authorization'),
  );
  const form = await context.req.parseBody();
  if (form.grant_type === 'refresh_token') {
    return refreshAccessToken(context, client.id, form);
  }
  if (
    form.grant_type !== 'authorization_code' ||
    typeof form.code !== 'string' ||
    !isValidCodeVerifier(form.code_verifier) ||
    typeof form.redirect_uri !== 'string'
  ) {
    throw new OAuthError(
      'invalid_grant',
      'An authorization code, redirect URI, and PKCE verifier are required.',
    );
  }
  const challenge = await createCodeChallenge(form.code_verifier);
  const accessToken = randomLoginProof();
  return context.get('db').transaction(async (tx) => {
    await activeOAuthClient(tx, client.id, true);
    const [request] = await tx
      .select()
      .from(oauthRequests)
      .where(
        and(
          eq(oauthRequests.code_hash, await hashLoginProof(form.code as string)),
          eq(oauthRequests.client_id, client.id),
          isNull(oauthRequests.consumed_at),
          gt(oauthRequests.code_expires_at, new Date().toISOString()),
        ),
      )
      .for('update');
    if (
      !request ||
      !request.approved_at ||
      request.data.redirectUri !== form.redirect_uri ||
      request.data.challenge !== challenge ||
      !request.data.grantId
    ) {
      throw new OAuthError(
        'invalid_grant',
        'The authorization code is invalid, expired, or belongs to another request.',
      );
    }
    const { grant } = await activeOAuthGrant(
      tx,
      request.data.grantId,
      context.get('companyIdentity'),
      true,
    );
    if (grant.user_id !== request.user_id || grant.client_id !== client.id) {
      throw new OAuthError('invalid_grant', 'Application access was revoked.');
    }
    await tx
      .update(oauthRequests)
      .set({ consumed_at: new Date().toISOString() })
      .where(eq(oauthRequests.id, request.id));
    if (request.data.kind === 'deployment') {
      const { token } = await issueProjectCredential(tx, {
        projectId: request.data.projectId ?? '',
        issuedBy: grant.user_id,
        binding: { kind: 'approval', approvalId: request.id },
        expiresAt: new Date(Math.max(Date.now() + 1000, Date.parse(request.expires_at))),
      });
      return context.json({
        access_token: token,
        token_type: 'Bearer',
        expires_in: Math.floor((Date.parse(request.expires_at) - Date.now()) / 1000),
        scope: 'deploy:approve',
        project_id: request.data.projectId,
        approval_id: request.id,
      });
    }
    await tx
      .update(oauthGrants)
      .set({ token_hash: await hashLoginProof(accessToken) })
      .where(eq(oauthGrants.id, grant.id));
    const refreshToken = randomLoginProof();
    await tx.insert(oauthRefreshTokens).values({
      id: crypto.randomUUID(),
      grant_id: grant.id,
      token_hash: await hashLoginProof(refreshToken),
      // The family ends with the login session the user approved it from.
      expires_at: new Date(grant.session.exp * 1000).toISOString(),
    });
    return context.json({
      access_token: accessToken,
      refresh_token: refreshToken,
      token_type: 'Bearer',
      expires_in: Math.max(0, Math.floor((Date.parse(grant.expires_at) - Date.now()) / 1000)),
      scope: grant.scopes.join(' '),
    });
  });
});

app.get('/userinfo', async (context) => {
  const { user, grant } = await oauthBearer(
    context.get('db'),
    context.req.header('Authorization'),
    context.get('companyIdentity'),
  );
  return context.json({
    sub: user.id,
    preferred_username: user.login,
    scope: grant.scopes.join(' '),
  });
});
app.post('/revoke', async (context) => {
  const client = await authenticateOAuthClient(
    context.get('db'),
    context.req.header('Authorization'),
  );
  const body = await context.req.parseBody();
  if (typeof body.token === 'string') {
    const hash = await hashLoginProof(body.token);
    await context.get('db').transaction(async (tx) => {
      const [byAccessToken] = await tx
        .update(oauthGrants)
        .set({ revoked_at: new Date().toISOString() })
        .where(and(eq(oauthGrants.client_id, client.id), eq(oauthGrants.token_hash, hash)))
        .returning({ id: oauthGrants.id });
      if (byAccessToken) {
        return;
      }
      const [byRefreshToken] = await tx
        .select({ grantId: oauthGrants.id })
        .from(oauthRefreshTokens)
        .innerJoin(oauthGrants, eq(oauthGrants.id, oauthRefreshTokens.grant_id))
        .where(and(eq(oauthRefreshTokens.token_hash, hash), eq(oauthGrants.client_id, client.id)));
      if (byRefreshToken) {
        await tx
          .update(oauthGrants)
          .set({ revoked_at: new Date().toISOString() })
          .where(eq(oauthGrants.id, byRefreshToken.grantId));
      }
    });
  }
  return context.body(null, 200);
});

app.post('/deployment-requests', async (context) => {
  const { grant } = await oauthBearer(
    context.get('db'),
    context.req.header('Authorization'),
    context.get('companyIdentity'),
  );
  const client = await activeOAuthClient(context.get('db'), grant.client_id);
  if (!client.scopes.includes('deploy:approve')) {
    throw new OAuthError('invalid_scope', 'Publishing is not enabled for this application.', 403);
  }
  const body = await context.req.json<{
    redirect_uri: string;
    state: string;
    code_challenge: string;
    code_challenge_method: string;
    slug: string;
    checkpoint: string;
    artifact: DeployArtifact;
  }>();
  validateAuthorization(
    client,
    body.redirect_uri,
    body.state,
    body.code_challenge,
    isDevBypass(context.env),
  );
  if (
    body.code_challenge_method !== 'S256' ||
    typeof body.slug !== 'string' ||
    body.slug.length > MAX_SLUG_LENGTH ||
    !/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(body.slug) ||
    typeof body.checkpoint !== 'string' ||
    !body.checkpoint ||
    body.checkpoint.length > 160 ||
    !body.artifact ||
    body.artifact.artifactVersion !== 1 ||
    !body.artifact.assetManifest ||
    typeof body.artifact.assetManifest !== 'object' ||
    Array.isArray(body.artifact.assetManifest)
  ) {
    throw new OAuthError(
      'invalid_request',
      'Provide a project name, checkpoint, and valid prepared deployment artifact.',
    );
  }
  const manifestError = validateManifestShape(body.artifact.manifest);
  if (manifestError) {
    throw new OAuthError('invalid_request', manifestError);
  }
  const artifact = createDeployArtifact(body.artifact);
  const data: OAuthRequestData = {
    kind: 'deployment',
    grantId: grant.id,
    redirectUri: body.redirect_uri,
    state: body.state,
    challenge: body.code_challenge,
    slug: body.slug,
    checkpoint: body.checkpoint,
    artifactDigest: await deployArtifactDigest(artifact),
    artifact: createDeployArtifact({
      manifest: artifact.manifest,
      assetManifest: artifact.assetManifest,
    }),
    workerModules: Object.keys(artifact.workerFiles ?? {}),
  };
  const request = await newRequest(context, client.id, data, false);
  return context.json(
    {
      authorization_url: origin(context) + '/oauth/authorize?request=' + request.id,
      request_id: request.id,
      expires_in: FLOW_SECONDS,
    },
    201,
  );
});

app.get('/connections', async (context) => {
  const session = await userSession(context);
  if (!session) {
    const request = await newRequest(
      context,
      null,
      { kind: 'connections', redirectUri: '', state: '', challenge: '' },
      true,
    );
    return loginPage(context, request.id);
  }
  const grants = await context
    .get('db')
    .select({ grant: oauthGrants, client: oauthClients })
    .from(oauthGrants)
    .innerJoin(oauthClients, eq(oauthClients.id, oauthGrants.client_id))
    .where(
      and(
        eq(oauthGrants.user_id, session.sub),
        isNull(oauthGrants.revoked_at),
        or(gt(oauthGrants.expires_at, new Date().toISOString()), hasLiveRefreshToken()),
      ),
    )
    .orderBy(desc(oauthGrants.created_at));
  context.header('Referrer-Policy', 'same-origin');
  return platformBrowserPage(
    context,
    'Connected apps',
    browserPageLead('Connected apps', context.get('user').login) +
      grants
        .map(
          ({ grant, client }) =>
            `<form method="post" action="/oauth/connections/revoke"><p>${h(client.name)} by ${h(client.operator)}</p><p>${grant.scopes.includes('preview:deploy') ? 'Identity access and private previews.' : 'Identity access.'} Each publish requires approval.</p><input type="hidden" name="grant" value="${h(grant.id)}"><button class="void-auth-button" type="submit">Disconnect</button></form>`,
        )
        .join('') +
      (grants.length ? '' : '<p>No connected apps.</p>'),
  );
});
app.post('/connections/revoke', async (context) => {
  requireBrowserOrigin(context);
  const session = await userSession(context);
  if (!session) {
    throw new OAuthError('access_denied', 'Sign in again.', 401);
  }
  const body = await context.req.parseBody();
  await context
    .get('db')
    .update(oauthGrants)
    .set({ revoked_at: new Date().toISOString() })
    .where(and(eq(oauthGrants.id, String(body.grant ?? '')), eq(oauthGrants.user_id, session.sub)));
  return context.redirect('/oauth/connections');
});
app.route('/', previews);
export default app;
