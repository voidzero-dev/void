import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vite-plus/test';
import { encodeCloudflareOperation } from '../../src/cli/cloudflare-process.ts';
import { inheritOnlyPlatformWorkerSecrets } from '../../src/cli/platform-installer-workers.ts';
import { resolveCloudflareOperationArgv } from '../../src/cli/preset.ts';

const VERSION_ID = '11111111-2222-4333-8444-555555555555';

/**
 * Upload a version through the bundled Cloudflare CLI against a local fake API whose Worker holds
 * `CF_API_TOKEN` and the retired `JWT_SECRET`, and return the upload metadata it sent.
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
      } else if (url.endsWith('/secrets')) {
        answer([
          { name: 'CF_API_TOKEN', type: 'secret_text' },
          { name: 'JWT_SECRET', type: 'secret_text' },
        ]);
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
    const [command, ...prefix] = resolveCloudflareOperationArgv();
    const output = await new Promise<string>((resolve) => {
      const child = execFile(
        command,
        [
          ...prefix,
          ...encodeCloudflareOperation({ type: 'versions.upload', configPath, secretsFilePath }),
        ],
        {
          cwd: directory,
          encoding: 'utf8',
          timeout: 20_000,
          maxBuffer: 1024 * 1024,
          env: {
            PATH: process.env.PATH,
            SYSTEMROOT: process.env.SYSTEMROOT,
            WINDIR: process.env.WINDIR,
            TMP: process.env.TMP,
            TEMP: process.env.TEMP,
            CI: 'true',
            CLOUDFLARE_ACCOUNT_ID: 'account',
            CLOUDFLARE_API_TOKEN: 'synthetic-token',
            CLOUDFLARE_API_BASE_URL: origin,
            WRANGLER_SEND_METRICS: 'false',
            WRANGLER_LOG_PATH: join(directory, 'logs'),
          },
        },
        (_error, stdout, stderr) => resolve(stdout + stderr),
      );
      child.stdin?.end();
    });
    expect(uploads, output).toHaveLength(1);
    // Inherited bindings must exist on the active version, or Cloudflare refuses the upload.
    expect(uploads[0].url).toContain('bindings_inherit=strict');
    const metadata = /name="metadata"\r?\n\r?\n(.+)\r?\n/.exec(uploads[0].body)?.[1];
    return JSON.parse(metadata ?? 'null') as Record<string, unknown>;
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
  expect(metadata.keep_bindings).toEqual(['secret_text', 'secret_key']);
}, 30_000);

it('inherits only the named secrets, so the upload leaves the retired root behind', async () => {
  const metadata = await uploadMetadata(inheritOnlyPlatformWorkerSecrets({}, ['CF_API_TOKEN']), {
    PLATFORM_PROXY_KEY: 'v1.key',
  });
  expect(metadata.keep_bindings).toEqual([]);
  expect(metadata.bindings).toEqual([
    { name: 'CF_API_TOKEN', type: 'inherit' },
    { name: 'PLATFORM_PROXY_KEY', type: 'secret_text', text: 'v1.key' },
  ]);
}, 30_000);
