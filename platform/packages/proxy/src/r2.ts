import { apiPath } from '@void/deploy-cloudflare/api';
import { Hono } from 'hono';
import { asString, isQueryValue } from './body.ts';
import {
  INVALID_REST_KEY,
  isRestNotFound,
  proxyCloudflareApi,
  restFallbackFailure,
  restObjectPath,
} from './cloudflare-rest.ts';
import { dispatchToWorker } from './dispatch.ts';
import { resolveResource } from './resolve.ts';
import type { ProxyEnv } from './types.ts';

const r2 = new Hono<ProxyEnv>();

// R2 transport fragments can be only a few KiB. Group finite downloads before
// the stream guard so each delivered block costs one live access check.
const blockSize = 1024 * 1024;

export function r2DownloadBlocks(body: ReadableStream<unknown>, headers: Headers) {
  const length = Number(headers.get('content-length'));
  if (!(length > 0) && !headers.has('etag') && !headers.has('x-void-r2-object')) {
    return body;
  }
  const size = Number.isSafeInteger(length) && length > 0 ? Math.min(blockSize, length) : blockSize;
  const reader = body.getReader();
  async function readBytes() {
    const { done, value } = await reader.read();
    if (done) {
      return;
    }
    if (!(value instanceof Uint8Array)) {
      throw new TypeError('Expected R2 response bytes');
    }
    return value;
  }
  let remainder: Uint8Array | undefined;
  let cancelled = false;
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const first = remainder ?? (await readBytes());
        if (cancelled) {
          return;
        }
        if (!first) {
          controller.close();
          return;
        }
        remainder = first.length > size ? first.subarray(size) : undefined;
        if (first.length >= size) {
          controller.enqueue(first.subarray(0, size));
          return;
        }
        const buffer = new Uint8Array(size);
        buffer.set(first);
        let used = first.length;
        while (used < size) {
          const value = await readBytes();
          if (cancelled) {
            return;
          }
          if (!value) {
            break;
          }
          const count = Math.min(size - used, value.length);
          buffer.set(value.subarray(0, count), used);
          used += count;
          if (count < value.length) {
            remainder = value.subarray(count);
          }
        }
        controller.enqueue(buffer.subarray(0, used));
      },
      cancel(reason) {
        cancelled = true;
        return reader.cancel(reason);
      },
    },
    { highWaterMark: 0 },
  );
}

r2.post('/get', async (context) => {
  const body = context.get('body');
  const projectId = context.get('projectId');
  const binding = asString(body.binding);
  const key = asString(body.key);

  if (!binding || !key) {
    return context.json({ error: 'binding and key required' }, 400);
  }

  // Try WfP dispatch first
  const dispatchRes = await dispatchToWorker(context.env, projectId, '/r2/get', body, {
    fallbackOnDispatchError: true,
  });
  if (dispatchRes) {
    return dispatchRes;
  }

  // Fallback: CF REST API
  let bucket: string;
  try {
    bucket = await resolveResource(
      context.env.API,
      context.env.JWT_SECRET,
      projectId,
      'r2',
      binding,
    );
  } catch {
    return context.json({ error: `unknown binding "${binding}"` }, 404);
  }

  const path = restObjectPath(context.env.CF_ACCOUNT_ID, 'r2', bucket, key);
  if (!path) {
    return context.json({ error: INVALID_REST_KEY }, 400);
  }

  // The object streams to the tenant, who bounds its read; the request is bounded to its headers.
  let cfRes: Response;
  try {
    cfRes = await proxyCloudflareApi(context.env).requestResponse('GET', path);
  } catch (error) {
    if (isRestNotFound(error)) {
      return context.json(null);
    }
    return restFallbackFailure(context, 'R2 get', error);
  }

  // Stream the object body back, preserve metadata in headers
  const headers = new Headers();
  headers.set('content-type', cfRes.headers.get('content-type') ?? 'application/octet-stream');
  for (const name of ['content-length', 'etag', 'last-modified']) {
    const value = cfRes.headers.get(name);
    if (value !== null) {
      headers.set(name, value);
    }
  }

  return new Response(cfRes.body, { headers });
});

r2.on('POST', ['/put', '/put-conditional'], async (context) => {
  const body = context.get('body');
  const projectId = context.get('projectId');
  const binding = asString(body.binding);
  const key = asString(body.key);
  const base64 = asString(body.base64);

  if (!binding || !key) {
    return context.json({ error: 'binding and key required' }, 400);
  }

  // Try WfP dispatch first
  const conditional = body.onlyIf !== undefined || context.req.path.endsWith('/put-conditional');
  const dispatchRes = await dispatchToWorker(
    context.env,
    projectId,
    conditional ? '/r2/put-conditional' : '/r2/put',
    body,
  );
  if (dispatchRes) {
    return dispatchRes;
  }

  if (conditional) {
    return context.json(
      {
        error:
          'R2 conditional writes require an active deployment with the current Void remote-binding handler. Update your Void platform and redeploy the project.',
      },
      501,
    );
  }

  // Fallback: CF REST API
  let bucket: string;
  try {
    bucket = await resolveResource(
      context.env.API,
      context.env.JWT_SECRET,
      projectId,
      'r2',
      binding,
    );
  } catch {
    return context.json({ error: `unknown binding "${binding}"` }, 404);
  }

  // Decode base64 value from JSON body, or use text value
  const data = base64
    ? Uint8Array.from(atob(base64), (ch) => ch.charCodeAt(0))
    : new TextEncoder().encode(String(body.value ?? ''));

  const path = restObjectPath(context.env.CF_ACCOUNT_ID, 'r2', bucket, key);
  if (!path) {
    return context.json({ error: INVALID_REST_KEY }, 400);
  }

  try {
    const cfRes = await proxyCloudflareApi(context.env).requestResponse('PUT', path, {
      rawBody: {
        body: data,
        contentType: asString(body.contentType) ?? 'application/octet-stream',
      },
    });
    void cfRes.body?.cancel().catch(() => {});
  } catch (error) {
    return restFallbackFailure(context, 'R2 put', error);
  }

  return context.json({ success: true });
});

r2.post('/delete', async (context) => {
  const body = context.get('body');
  const projectId = context.get('projectId');
  const binding = asString(body.binding);

  if (!binding) {
    return context.json({ error: 'binding required' }, 400);
  }

  const keys =
    Array.isArray(body.keys) && body.keys.every((key): key is string => typeof key === 'string')
      ? body.keys
      : typeof body.key === 'string'
        ? [body.key]
        : [];

  if (keys.length === 0) {
    return context.json({ error: 'key or keys required' }, 400);
  }

  // Try WfP dispatch first
  const dispatchRes = await dispatchToWorker(context.env, projectId, '/r2/delete', body);
  if (dispatchRes) {
    return dispatchRes;
  }

  // Fallback: CF REST API
  let bucket: string;
  try {
    bucket = await resolveResource(
      context.env.API,
      context.env.JWT_SECRET,
      projectId,
      'r2',
      binding,
    );
  } catch {
    return context.json({ error: `unknown binding "${binding}"` }, 404);
  }

  // Refuse the whole batch before deleting anything.
  const paths: Array<string> = [];
  for (const key of keys) {
    const path = restObjectPath(context.env.CF_ACCOUNT_ID, 'r2', bucket, key);
    if (!path) {
      return context.json({ error: INVALID_REST_KEY }, 400);
    }
    paths.push(path);
  }

  const api = proxyCloudflareApi(context.env);
  for (const path of paths) {
    try {
      const cfRes = await api.requestResponse('DELETE', path);
      void cfRes.body?.cancel().catch(() => {});
    } catch (error) {
      if (!isRestNotFound(error)) {
        return restFallbackFailure(context, 'R2 delete', error);
      }
    }
  }

  return context.json({ success: true });
});

r2.post('/list', async (context) => {
  const body = context.get('body');
  const projectId = context.get('projectId');
  const binding = asString(body.binding);

  if (!binding) {
    return context.json({ error: 'binding required' }, 400);
  }

  // Try WfP dispatch first
  const dispatchRes = await dispatchToWorker(context.env, projectId, '/r2/list', body, {
    fallbackOnDispatchError: true,
  });
  if (dispatchRes) {
    return dispatchRes;
  }

  // Fallback: CF REST API
  let bucket: string;
  try {
    bucket = await resolveResource(
      context.env.API,
      context.env.JWT_SECRET,
      projectId,
      'r2',
      binding,
    );
  } catch {
    return context.json({ error: `unknown binding "${binding}"` }, 404);
  }

  let page;
  try {
    page = await proxyCloudflareApi(context.env).requestEnvelope<ReadonlyArray<{
      key: string;
      size: number;
      last_modified?: string;
    }> | null>(
      'GET',
      apiPath`/accounts/${context.env.CF_ACCOUNT_ID}/r2/buckets/${bucket}/objects`,
      {
        query: {
          prefix: asString(body.prefix) || undefined,
          per_page: isQueryValue(body.limit) ? String(body.limit) : undefined,
          cursor: asString(body.cursor) || undefined,
          delimiter: asString(body.delimiter) || undefined,
        },
      },
    );
  } catch (error) {
    return restFallbackFailure(context, 'R2 list', error);
  }

  return context.json({
    objects: (page.result ?? []).map((object) => ({
      key: object.key,
      size: object.size,
      lastModified: object.last_modified ?? '',
    })),
    truncated: !!page.result_info?.cursor,
    cursor: page.result_info?.cursor ?? null,
  });
});

r2.post('/head', async (context) => {
  const body = context.get('body');
  const projectId = context.get('projectId');
  const binding = asString(body.binding);
  const key = asString(body.key);

  if (!binding || !key) {
    return context.json({ error: 'binding and key required' }, 400);
  }

  // Try WfP dispatch first
  const dispatchRes = await dispatchToWorker(context.env, projectId, '/r2/head', body, {
    fallbackOnDispatchError: true,
  });
  if (dispatchRes) {
    return dispatchRes;
  }

  // Fallback: CF REST API
  let bucket: string;
  try {
    bucket = await resolveResource(
      context.env.API,
      context.env.JWT_SECRET,
      projectId,
      'r2',
      binding,
    );
  } catch {
    return context.json({ error: `unknown binding "${binding}"` }, 404);
  }

  const path = restObjectPath(context.env.CF_ACCOUNT_ID, 'r2', bucket, key);
  if (!path) {
    return context.json({ error: INVALID_REST_KEY }, 400);
  }

  let cfRes: Response;
  try {
    cfRes = await proxyCloudflareApi(context.env).requestResponse('HEAD', path);
  } catch (error) {
    if (isRestNotFound(error)) {
      return context.json(null);
    }
    return restFallbackFailure(context, 'R2 head', error);
  }

  return context.json({
    key,
    size: Number.parseInt(cfRes.headers.get('content-length') ?? '0'),
    etag: cfRes.headers.get('etag') ?? '',
    lastModified: cfRes.headers.get('last-modified') ?? '',
    contentType: cfRes.headers.get('content-type') ?? 'application/octet-stream',
  });
});

export { r2 };
