import { expect, it } from 'vite-plus/test';
import {
  CLOUDFLARE_CLI_USER_AGENT,
  cloudflareRegistryCredentials,
  createCloudflareApi,
  pushOciImage,
  uploadCloudflareAssets,
} from '../../src/api/index.ts';

const envelope = (result: unknown) =>
  Response.json({ success: true, errors: [], messages: [], result });

it('sends the cf CLI User-Agent on every API, asset and registry request', async () => {
  expect(CLOUDFLARE_CLI_USER_AGENT).toBe('cf-cli/1.1.0');
  const sent: Array<{ request: string; userAgent: string | null }> = [];
  const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    // Read the body as a receiver would; the asset uploader waits for its stream to be read.
    if (init?.body) {
      await new Response(init.body).arrayBuffer();
    }
    sent.push({
      request: `${method} ${url.host}${url.pathname}`,
      userAgent: new Headers(init?.headers).get('User-Agent'),
    });
    if (url.host === 'registry.cloudflare.com') {
      if (method === 'HEAD') {
        return new Response(null, { status: 404 });
      }
      if (method === 'POST') {
        return new Response(null, {
          status: 202,
          headers: { Location: '/v2/acct/app/blobs/uploads/session-1?state=x' },
        });
      }
      return new Response(null, {
        status: 201,
        headers: { 'docker-content-digest': 'sha256:manifest' },
      });
    }
    if (url.pathname.endsWith('/assets-upload-session')) {
      return envelope({ jwt: 'session', buckets: [['aaa']] });
    }
    if (url.pathname.endsWith('/workers/assets/upload')) {
      return envelope({ jwt: 'done' });
    }
    if (url.pathname.endsWith('/credentials')) {
      return envelope({ username: 'user', password: 'secret' });
    }
    return envelope({ id: 'user' });
  };
  const api = createCloudflareApi({
    auth: () => ({ Authorization: 'Bearer token' }),
    fetch,
    // Neither the client's headers nor a request's can replace it.
    headers: { 'User-Agent': 'something-else' },
  });

  await api.request('GET', '/user', { headers: { 'User-Agent': 'another' } });
  await uploadCloudflareAssets(api, 'acct', {
    target: { scriptName: 'app' },
    manifest: { '/index.html': { hash: 'aaa', size: 3 } },
    readAsset: async () => new TextEncoder().encode('<p>'),
    contentType: () => 'text/html',
  });
  await pushOciImage({
    target: {
      repository: 'acct/app',
      authorization: await cloudflareRegistryCredentials(api, 'acct'),
      fetch,
    },
    manifest: {
      bytes: new TextEncoder().encode('{"schemaVersion":2}'),
      mediaType: 'application/vnd.oci.image.manifest.v1+json',
      digest: 'sha256:manifest',
    },
    reference: 'latest',
    blobs: [{ digest: 'sha256:layer', size: 1, open: async () => new Uint8Array(1) }],
  });

  expect(sent.map(({ request }) => request)).toEqual([
    'GET api.cloudflare.com/client/v4/user',
    'POST api.cloudflare.com/client/v4/accounts/acct/workers/scripts/app/assets-upload-session',
    'POST api.cloudflare.com/client/v4/accounts/acct/workers/assets/upload',
    'POST api.cloudflare.com/client/v4/accounts/acct/containers/registries/registry.cloudflare.com/credentials',
    'HEAD registry.cloudflare.com/v2/acct/app/blobs/sha256:layer',
    'POST registry.cloudflare.com/v2/acct/app/blobs/uploads/',
    'PUT registry.cloudflare.com/v2/acct/app/blobs/uploads/session-1',
    'PUT registry.cloudflare.com/v2/acct/app/manifests/latest',
  ]);
  expect(sent.every(({ userAgent }) => userAgent === 'cf-cli/1.1.0')).toBe(true);
});
