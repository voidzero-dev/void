import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vite-plus/test';
import { executeCloudflareOperation } from '../../src/cli/cloudflare-executor.ts';
import { inheritOnlyPlatformWorkerSecrets } from '../../src/cli/platform-installer-workers.ts';

const VERSION_ID = '11111111-2222-4333-8444-555555555555';

/**
 * Upload a version through Void's Cloudflare executor against a local fake API whose Worker holds
 * `CF_API_TOKEN` and the retired `JWT_SECRET`, and return the version metadata it sent.
 */
async function uploadMetadata(
  config: Record<string, unknown>,
  secrets: Record<string, string>,
): Promise<Record<string, unknown>> {
  const directory = await mkdtemp(join(tmpdir(), 'void-worker-secret-inheritance-'));
  const uploads: Array<{ url: string; body: string }> = [];
  // A synthetic credential and a loopback server: nothing can reach a real account.
  const server = createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => {
      body += chunk;
    });
    request.on('end', () => {
      const url = request.url ?? '';
      response.setHeader('Content-Type', 'application/json');
      const answer = (result: unknown) => response.end(JSON.stringify({ success: true, result }));
      if (request.method === 'POST' && url.includes('/versions')) {
        uploads.push({ url, body });
        answer({ id: VERSION_ID, number: 2, metadata: { has_preview: false }, resources: {} });
      } else if (url.endsWith('/secrets') || url.endsWith('/settings')) {
        const bindings = [
          { name: 'CF_API_TOKEN', type: 'secret_text' },
          { name: 'JWT_SECRET', type: 'secret_text' },
        ];
        answer(url.endsWith('/secrets') ? bindings : { bindings });
      } else if (url.includes('/workers/services/')) {
        answer({
          id: 'void-proxy',
          default_environment: {
            environment: 'production',
            script: { id: 'void-proxy', etag: 'etag', last_deployed_from: 'wrangler' },
          },
        });
      } else {
        answer({});
      }
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}/client/v4`;
    await writeFile(
      join(directory, 'worker.mjs'),
      'export default { fetch() { return new Response("local test"); } };',
    );
    const configPath = join(directory, 'wrangler.json');
    await writeFile(
      configPath,
      JSON.stringify({
        name: 'void-proxy',
        account_id: 'account',
        main: 'worker.mjs',
        compatibility_date: '2026-02-24',
        workers_dev: false,
        preview_urls: false,
        no_bundle: true,
        ...config,
      }),
    );
    const secretsFilePath = join(directory, 'secrets.json');
    await writeFile(secretsFilePath, JSON.stringify(secrets));
    const result = await executeCloudflareOperation(
      { type: 'versions.upload', configPath, secretsFilePath },
      {
        root: directory,
        accountId: 'account',
        apiBaseUrl: origin,
        apiToken: 'synthetic-token',
        capture: true,
      },
    );
    const output = result.stderr;
    expect(uploads, output).toHaveLength(1);
    const metadata = JSON.parse(uploads[0].body) as Record<string, unknown>;
    // Nothing is kept implicitly: each inherited binding is named, and Cloudflare refuses the
    // upload (10057) when the version it inherits from has no such binding.
    expect(metadata).not.toHaveProperty('keep_bindings');
    return metadata;
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
      server.closeAllConnections();
    });
    await rm(directory, { recursive: true, force: true });
  }
}

it('keeps every secret by type in a plain upload, including a retired root', async () => {
  const metadata = await uploadMetadata({}, { PLATFORM_PROXY_KEY: 'v1.key' });
  expect(metadata.bindings).toEqual([
    { name: 'PLATFORM_PROXY_KEY', type: 'secret_text', text: 'v1.key' },
    { name: 'CF_API_TOKEN', type: 'inherit' },
    { name: 'JWT_SECRET', type: 'inherit' },
  ]);
}, 30_000);

it('inherits only the named secrets, so the upload leaves the retired root behind', async () => {
  const metadata = await uploadMetadata(inheritOnlyPlatformWorkerSecrets({}, ['CF_API_TOKEN']), {
    PLATFORM_PROXY_KEY: 'v1.key',
  });
  expect(metadata.bindings).toEqual([
    { name: 'PLATFORM_PROXY_KEY', type: 'secret_text', text: 'v1.key' },
    { name: 'CF_API_TOKEN', type: 'inherit' },
  ]);
}, 30_000);
