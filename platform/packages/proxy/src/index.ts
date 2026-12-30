import { PlatformHeader } from '@void/edge/platform-headers';
import { checkVoidCredential } from '@void/edge/void-header-strip';
import { platformFeatureOffMessage } from '@void/platform';
import { verifyEmailReceipt } from '@void/platform/email-protocol';
import { withFeatureSettings } from '@voidcloud/api/feature-settings';
import { isProjectId } from '@voidcloud/api/id';
import type { ProxyAuthorizationGrant } from '@voidcloud/api/proxy-token';
import { Hono } from 'hono';
import type { Context } from 'hono';
import { cors } from 'hono/cors';
import { aiDeliveryStream } from './ai-stream.ts';
import { ai } from './ai.ts';
import { authorizeProxyRequest } from './authorize.ts';
import type { ProxyAuthorization } from './authorize.ts';
import { asString } from './body.ts';
import { proxyCapabilityEnabled } from './capabilities.ts';
import { d1 } from './d1.ts';
import { email } from './email.ts';
import { flags } from './flags.ts';
import { guardHumanStream } from './human-stream.ts';
import { proxyKeyring } from './keyring.ts';
import { kv } from './kv.ts';
import { checkUsageBlock } from './metered.ts';
import { isPlatformDisabled } from './platform-lifecycle.ts';
import { verifyTenantProxyToken } from './proxy-token.ts';
import { r2, r2DownloadBlocks } from './r2.ts';
import {
  readRequestJson,
  requestBodyMaxBytes,
  RequestBodyError,
  requestFilesMaxBytes,
  VERIFIED_REQUEST_BODY_DEADLINE_MS,
} from './request-body.ts';
import { revalidate } from './revalidate.ts';
import type { ProxyBody, ProxyEnv } from './types.ts';

const app = new Hono<ProxyEnv>();

/** Relays the API's refusal; a header that is not `Bearer <token>` never reaches it. */
function refuseBearer(
  context: Context<ProxyEnv>,
  refusal: Extract<ProxyAuthorization, { ok: false }> | null,
): Response {
  return refusal
    ? context.json({ error: refusal.error, message: refusal.message }, refusal.status)
    : context.json(
        {
          error: 'invalid_token',
          message: 'Send the platform token as `Authorization: Bearer <token>`.',
        },
        401,
      );
}

app.use('/*', async (context, next) => {
  try {
    context.env = await withFeatureSettings(context.env);
  } catch (error) {
    console.error('[features] reading the settings failed:', error);
    return context.json(
      {
        error: 'platform unavailable',
        message: 'The platform could not read its feature settings. Try again.',
      },
      503,
    );
  }
  const installerProbe =
    context.req.path === '/health' &&
    checkVoidCredential(
      context.req.raw.headers,
      PlatformHeader.ProbeAuth,
      context.env.PLATFORM_HEALTH_PROBE_TOKEN,
    );
  if (!installerProbe && (await isPlatformDisabled(context.env))) {
    return context.json({ error: 'Platform disabled' }, 503);
  }
  try {
    proxyKeyring(context.env);
  } catch {
    return context.json({ error: 'Proxy signing keys are unavailable' }, 503);
  }
  await next();
});

app.use(
  '/*',
  cors({
    origin: '*',
    allowMethods: ['POST', 'OPTIONS'],
    allowHeaders: ['content-type', 'authorization'],
  }),
);

app.get('/health', (context) =>
  context.json({
    ok: true,
    bindings: {
      ai: !!context.env.AI,
      kv: !!context.env.ROUTING,
      // False on an existing hosted proxy that still derives its keys from JWT_SECRET.
      proxyKey: context.env.PLATFORM_PROXY_KEY !== undefined,
      api: !!context.env.API,
      sendEmail: !!context.env.SEND_EMAIL,
      browser: !!context.env.BROWSER,
      images: !!context.env.IMAGES,
      emailDomain: !!context.env.EMAIL_SENDER_DOMAIN,
    },
  }),
);

// Reject non-POST for all other routes
app.all('/*', async (context, next) => {
  if (context.req.method !== 'POST') {
    return context.json({ error: 'method not allowed' }, 405);
  }
  await next();
});

// The tenant calls this over its internal service binding. EMAIL_SIGNING_SECRET never
// enters the tenant, so a project token cannot mint a gateway receipt.
app.post('/email/verify-receipt', async (context) => {
  let input: ProxyBody;
  try {
    input = await readRequestJson(context.req.raw, 2 * 1024);
  } catch {
    return context.json({ valid: false }, 400);
  }
  if (
    typeof input.projectId !== 'string' ||
    input.projectId.length > 128 ||
    typeof input.deploymentId !== 'string' ||
    input.deploymentId.length > 128 ||
    typeof input.recipient !== 'string' ||
    input.recipient.length > 320 ||
    typeof input.receipt !== 'string' ||
    input.receipt.length > 1536
  ) {
    return context.json({ valid: false }, 400);
  }
  if (!isProjectId(input.projectId)) {
    return context.json({ valid: false }, 403);
  }
  const tokenCheck = await verifyTenantProxyToken(
    context.env,
    input.projectId,
    context.req.header('x-void-internal') ?? '',
  );
  if (tokenCheck !== 'ok') {
    return context.json({ valid: false }, tokenCheck === 'unavailable' ? 503 : 403);
  }
  if (!context.env.EMAIL_SIGNING_SECRET) {
    return context.json({ valid: false }, 503);
  }
  const claims = await verifyEmailReceipt(input.receipt, context.env.EMAIL_SIGNING_SECRET, {
    projectId: input.projectId,
    deploymentId: input.deploymentId,
    recipient: input.recipient,
  });
  return context.json({ valid: claims !== null, receiptId: claims?.receiptId });
});

// The former relay endpoint is gone. Reject it before the generic JSON auth
// middleware so an untrusted MIME stream is never parsed or buffered here.
app.post('/email/relay', (context) => context.json({ error: 'not found' }, 404));

// Auth middleware — parses body, authenticates, sets projectId
app.post('/*', async (context, next) => {
  const url = new URL(context.req.url);
  const path = url.pathname;

  // Check credentials before buffering up to 8 MiB of JSON. Body tokens
  // (projectId + aiToken) come only from deployed Workers over the
  // __VOID_PROXY service binding, which calls bare hosts (https://ai-proxy,
  // https://proxy, https://email-proxy). Public hostnames always contain a dot,
  // so a public request without a header is refused unread. A bearer is
  // authorized by the API without a project first, so an invalid one is also
  // refused unread; the project in the body is checked after it is read.
  const authHeader = context.req.header('authorization');
  if (authHeader === undefined && url.hostname.includes('.')) {
    return context.json(
      {
        error: 'authorization required',
        message: 'Send a Void platform token in the Authorization header.',
      },
      401,
    );
  }
  let bearer: Readonly<{
    bearer: string;
    proxyOrigin: string;
    accessAssertion?: string;
    grant: ProxyAuthorizationGrant;
  }> | null = null;
  if (authHeader !== undefined) {
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
    const accessAssertion = context.req.header('Cf-Access-Jwt-Assertion');
    const request = {
      bearer: token,
      proxyOrigin: url.origin,
      ...(accessAssertion ? { accessAssertion } : {}),
    };
    const authorization = token
      ? await authorizeProxyRequest(context.env, { kind: 'bearer', ...request })
      : null;
    if (!authorization?.ok) {
      return refuseBearer(context, authorization);
    }
    bearer = { ...request, grant: authorization.grant };
  }

  let body: ProxyBody;
  try {
    // Five MiB of MIME expands to about seven MiB of base64, plus JSON metadata.
    const maxBytes =
      path === '/email' || path.startsWith('/email/') ? 8 * 1024 * 1024 : requestBodyMaxBytes(path);
    body = await readRequestJson(
      context.req.raw,
      maxBytes,
      bearer ? VERIFIED_REQUEST_BODY_DEADLINE_MS : undefined,
    );
  } catch (error) {
    if (path !== '/email' && !path.startsWith('/email/') && error instanceof RequestBodyError) {
      const maxFileBytes = error.status === 413 ? requestFilesMaxBytes(path) : undefined;
      return context.json({ error: error.message, maxFileBytes }, error.status);
    }
    return context.json({ error: 'invalid JSON body' }, 400);
  }
  context.set('body', body);

  let revalidateHuman: (() => Promise<boolean>) | undefined;
  if (bearer) {
    const projectId = asString(body.projectId);
    if (!projectId) {
      return context.json({ error: 'projectId required' }, 400);
    }
    if (bearer.grant.principal === 'credential') {
      // A credential such as a prerender token is pinned to the project the API
      // issued it for. Never accept a caller-selected projectId instead.
      if (bearer.grant.projectId !== projectId) {
        return context.json(
          {
            error: 'credential_project_mismatch',
            message:
              'This prerender token does not match the requested project. Restart the build with a prerender token issued for the selected project.',
          },
          403,
        );
      }
    } else {
      // A person's session needs deploy access to this project, checked again
      // while a response streams so a revoked session stops it.
      const { bearer: token, proxyOrigin, accessAssertion } = bearer;
      const authorizeProject = () =>
        authorizeProxyRequest(context.env, {
          kind: 'bearer',
          bearer: token,
          proxyOrigin,
          projectId,
          ...(accessAssertion ? { accessAssertion } : {}),
        });
      const authorization = await authorizeProject();
      if (!authorization.ok) {
        return refuseBearer(context, authorization);
      }
      revalidateHuman = async () => (await authorizeProject()).ok;
    }
    context.set('projectId', projectId);
  } else {
    // Service binding path (production) — verify the project token
    const projectId = asString(body.projectId);
    const aiToken = asString(body.aiToken);
    if (!projectId || !aiToken) {
      return context.json({ error: 'projectId and aiToken required' }, 400);
    }
    if (!isProjectId(projectId)) {
      return context.json({ error: 'invalid project token' }, 403);
    }
    const tokenCheck = await verifyTenantProxyToken(context.env, projectId, aiToken);
    if (tokenCheck === 'unavailable') {
      return context.json({ error: 'project token state unavailable' }, 503);
    }
    if (tokenCheck === 'invalid') {
      return context.json({ error: 'invalid project token' }, 403);
    }
    context.set('projectId', projectId);
  }
  await next();
  if (
    revalidateHuman &&
    context.res.body &&
    (context.res.headers.get('content-type')?.includes('text/event-stream') ||
      path.startsWith('/ai/') ||
      path === '/r2/get')
  ) {
    let stream = context.res.body;
    if (path === '/r2/get') {
      stream = r2DownloadBlocks(stream, context.res.headers);
    } else if (path.startsWith('/ai/')) {
      stream = aiDeliveryStream(stream);
    }
    context.res = new Response(
      guardHumanStream(stream, revalidateHuman, context.req.raw.signal),
      context.res,
    );
  }
});

// Check the installation capability before spending quota or calling AI.
app.post('/ai/*', async (context, next) => {
  if (!proxyCapabilityEnabled(context.env.PLATFORM_CAPABILITIES, 'ai')) {
    return context.json(
      {
        error: 'platform capability unavailable',
        capability: 'ai',
        message: platformFeatureOffMessage('ai', context.env),
      },
      501,
    );
  }
  const blocked = await checkUsageBlock(context.env, 'ai', context.get('projectId'), 'AI');
  if (blocked) {
    return blocked;
  }
  await next();
});

// Same gate for the email group. A deployed worker on a platform without
// the email module still holds `__VOID_PROXY` and a valid project token, so
// an explicit-`from` `sendEmail()` reaches `/email/send` and would otherwise
// answer with the sender-domain / send-binding configuration failures — or
// send, if the operator left the bindings in place.
app.post('/email/*', async (context, next) => {
  if (!proxyCapabilityEnabled(context.env.PLATFORM_CAPABILITIES, 'email')) {
    return context.json(
      {
        error: 'platform capability unavailable',
        capability: 'email',
        message: platformFeatureOffMessage('email', context.env),
      },
      501,
    );
  }
  await next();
});

// Route groups
app.route('/ai', ai);
app.route('/d1', d1);
app.route('/kv', kv);
app.route('/flags', flags);
app.route('/r2', r2);
app.route('/revalidate', revalidate);
app.route('/email', email);

export default { fetch: app.fetch };
export { BrowserRun } from './browser.ts';
export { Images } from './images.ts';
export { WorkersAi } from './workers-ai.ts';
