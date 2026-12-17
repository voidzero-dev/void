import { apiPath } from '@void/deploy-cloudflare/api';
import { Hono } from 'hono';
import { asString, isQueryValue } from './body.ts';
import {
  INVALID_REST_KEY,
  isRestNotFound,
  proxyCloudflareApi,
  REST_BODY_DEADLINE_MS,
  restFallbackFailure,
  restObjectPath,
} from './cloudflare-rest.ts';
import { dispatchToWorker } from './dispatch.ts';
import { resolveResource } from './resolve.ts';
import type { ProxyEnv } from './types.ts';

const kv = new Hono<ProxyEnv>();

kv.post('/get', async (context) => {
  const body = context.get('body');
  const projectId = context.get('projectId');
  const binding = asString(body.binding);
  const key = asString(body.key);

  if (!binding || !key) {
    return context.json({ error: 'binding and key required' }, 400);
  }

  // Try WfP dispatch first
  const dispatchRes = await dispatchToWorker(context.env, projectId, '/kv/get', body, {
    fallbackOnDispatchError: true,
  });
  if (dispatchRes) {
    return dispatchRes;
  }

  // Fallback: CF REST API
  let nsId: string;
  try {
    nsId = await resolveResource(context.env.API, context.env.JWT_SECRET, projectId, 'kv', binding);
  } catch {
    return context.json({ error: `unknown binding "${binding}"` }, 404);
  }

  const path = restObjectPath(context.env.CF_ACCOUNT_ID, 'kv', nsId, key);
  if (!path) {
    return context.json({ error: INVALID_REST_KEY }, 400);
  }

  const type = asString(body.type) ?? 'text';
  try {
    // A streamed value is the tenant's to read; a buffered one is read within the deadline.
    const cfRes = await proxyCloudflareApi(context.env).requestResponse(
      'GET',
      path,
      type === 'stream' ? {} : { signal: AbortSignal.timeout(REST_BODY_DEADLINE_MS) },
    );
    if (type === 'stream') {
      return new Response(cfRes.body, {
        headers: { 'content-type': 'application/octet-stream' },
      });
    }
    if (type === 'arrayBuffer') {
      return new Response(await cfRes.arrayBuffer(), {
        headers: { 'content-type': 'application/octet-stream' },
      });
    }
    const text = await cfRes.text();
    if (type !== 'json') {
      return context.json(text);
    }
    try {
      return context.json(JSON.parse(text) as unknown);
    } catch {
      return context.json({ error: 'KV value is not valid JSON' }, 502);
    }
  } catch (error) {
    if (isRestNotFound(error)) {
      return context.json(null);
    }
    return restFallbackFailure(context, 'KV get', error);
  }
});

kv.post('/put', async (context) => {
  const body = context.get('body');
  const projectId = context.get('projectId');
  const binding = asString(body.binding);
  const key = asString(body.key);

  if (!binding || !key) {
    return context.json({ error: 'binding and key required' }, 400);
  }

  // Try WfP dispatch first
  const dispatchRes = await dispatchToWorker(context.env, projectId, '/kv/put', body);
  if (dispatchRes) {
    return dispatchRes;
  }

  // Fallback: CF REST API
  let nsId: string;
  try {
    nsId = await resolveResource(context.env.API, context.env.JWT_SECRET, projectId, 'kv', binding);
  } catch {
    return context.json({ error: `unknown binding "${binding}"` }, 404);
  }

  let value: string | Uint8Array<ArrayBuffer>;
  let contentType = 'text/plain';
  if (body.base64 === true && typeof body.value === 'string') {
    // Decode base64-encoded binary data from the client
    const binary = atob(body.value);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    value = bytes;
    contentType = 'application/octet-stream';
  } else {
    value = typeof body.value === 'string' ? body.value : JSON.stringify(body.value);
  }

  const path = restObjectPath(context.env.CF_ACCOUNT_ID, 'kv', nsId, key);
  if (!path) {
    return context.json({ error: INVALID_REST_KEY }, 400);
  }

  try {
    const cfRes = await proxyCloudflareApi(context.env).requestResponse('PUT', path, {
      query: {
        expiration: isQueryValue(body.expiration) ? String(body.expiration) : undefined,
        expiration_ttl: isQueryValue(body.expiration_ttl) ? String(body.expiration_ttl) : undefined,
      },
      rawBody: { body: value, contentType },
    });
    void cfRes.body?.cancel().catch(() => {});
  } catch (error) {
    return restFallbackFailure(context, 'KV put', error);
  }

  return context.json({ success: true });
});

kv.post('/delete', async (context) => {
  const body = context.get('body');
  const projectId = context.get('projectId');
  const binding = asString(body.binding);
  const key = asString(body.key);

  if (!binding || !key) {
    return context.json({ error: 'binding and key required' }, 400);
  }

  // Try WfP dispatch first
  const dispatchRes = await dispatchToWorker(context.env, projectId, '/kv/delete', body);
  if (dispatchRes) {
    return dispatchRes;
  }

  // Fallback: CF REST API
  let nsId: string;
  try {
    nsId = await resolveResource(context.env.API, context.env.JWT_SECRET, projectId, 'kv', binding);
  } catch {
    return context.json({ error: `unknown binding "${binding}"` }, 404);
  }

  const path = restObjectPath(context.env.CF_ACCOUNT_ID, 'kv', nsId, key);
  if (!path) {
    return context.json({ error: INVALID_REST_KEY }, 400);
  }

  try {
    const cfRes = await proxyCloudflareApi(context.env).requestResponse('DELETE', path);
    void cfRes.body?.cancel().catch(() => {});
  } catch (error) {
    // 404 is fine — delete is idempotent
    if (!isRestNotFound(error)) {
      return restFallbackFailure(context, 'KV delete', error);
    }
  }

  return context.json({ success: true });
});

kv.post('/list', async (context) => {
  const body = context.get('body');
  const projectId = context.get('projectId');
  const binding = asString(body.binding);

  if (!binding) {
    return context.json({ error: 'binding required' }, 400);
  }

  // Try WfP dispatch first
  const dispatchRes = await dispatchToWorker(context.env, projectId, '/kv/list', body, {
    fallbackOnDispatchError: true,
  });
  if (dispatchRes) {
    return dispatchRes;
  }

  // Fallback: CF REST API
  let nsId: string;
  try {
    nsId = await resolveResource(context.env.API, context.env.JWT_SECRET, projectId, 'kv', binding);
  } catch {
    return context.json({ error: `unknown binding "${binding}"` }, 404);
  }

  let page;
  try {
    page = await proxyCloudflareApi(context.env).requestEnvelope<ReadonlyArray<{
      name: string;
    }> | null>(
      'GET',
      apiPath`/accounts/${context.env.CF_ACCOUNT_ID}/storage/kv/namespaces/${nsId}/keys`,
      {
        query: {
          prefix: asString(body.prefix) || undefined,
          limit: isQueryValue(body.limit) ? String(body.limit) : undefined,
          cursor: asString(body.cursor) || undefined,
        },
      },
    );
  } catch (error) {
    return restFallbackFailure(context, 'KV list', error);
  }
  return context.json({
    keys: page.result ?? [],
    list_complete: !page.result_info?.cursor,
    cursor: page.result_info?.cursor ?? null,
  });
});

export { kv };
