import { cloudflareBearerAuth, createCloudflareApi } from '@void/deploy-cloudflare/api';
import type { CloudflareApi, CloudflareApiRetryPolicy } from '@void/deploy-cloudflare/api';

/** One request the fake Cloudflare API received. */
export type FakeCloudflareRequest = {
  method: string;
  /** The path after `/client/v4`. */
  path: string;
  query: URLSearchParams;
  headers: Headers;
  /** The parsed JSON body, if the request sent JSON. */
  json?: unknown;
  /** The multipart body, if the request sent a form. */
  form?: FormData;
};

/** A Cloudflare API error envelope with one reason. */
export function cloudflareApiFailure(status: number, code: number, message: string): Response {
  return Response.json(
    { success: false, errors: [{ code, message }], messages: [], result: null },
    { status },
  );
}

/**
 * A Cloudflare API client whose requests go to `route`. A route returns the envelope's `result`,
 * or a `Response` to send as is; `undefined` fails the request as unexpected.
 */
export function fakeCloudflareApi(
  route: (request: FakeCloudflareRequest) => unknown,
  /** The client's retry policy. Requests are tried once unless a test asks for retries. */
  retry: CloudflareApiRetryPolicy = { attempts: 1, baseDelayMs: 0, maxDelayMs: 0 },
): {
  api: CloudflareApi;
  requests: Array<FakeCloudflareRequest>;
} {
  const requests: Array<FakeCloudflareRequest> = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const type = request.headers.get('content-type') ?? '';
    const received: FakeCloudflareRequest = {
      method: request.method,
      path: url.pathname.replace(/^\/client\/v4/, ''),
      query: url.searchParams,
      headers: request.headers,
      ...(type.includes('application/json') ? { json: await request.json() } : {}),
      ...(type.includes('multipart/form-data') ? { form: await request.formData() } : {}),
    };
    requests.push(received);
    const result = await route(received);
    if (result instanceof Response) {
      return result;
    }
    if (result === undefined) {
      return cloudflareApiFailure(
        400,
        9999,
        `Unexpected request ${received.method} ${received.path}`,
      );
    }
    return Response.json({ success: true, errors: [], messages: [], result });
  };
  return {
    api: createCloudflareApi({
      auth: cloudflareBearerAuth('test-token'),
      fetch,
      baseUrl: 'https://api.example.test/client/v4',
      retry,
    }),
    requests,
  };
}
